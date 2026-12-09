/*
 * StockFlow v2.0 — Simulador de reposición de inventario
 * v2.0: tope de presupuesto con asignación por urgencia, filtros por estado y
 *       exportación de la orden de compra en CSV.
 * JavaScript sin dependencias. Se usa un IIFE con módulos internos (en vez de
 * ES modules) para que funcione igual abriendo index.html con file:// y en Vercel.
 */
(function () {
  'use strict';

  /* ======================================================================
   * Config: constantes, columnas, límites y datos ficticios
   * ==================================================================== */
  const Config = Object.freeze({
    COLUMNS: ['sku', 'nombre', 'categoria', 'stock_actual', 'demanda_diaria', 'lead_time_dias', 'costo_unitario'],

    LABELS: {
      sku: 'SKU',
      nombre: 'Nombre',
      categoria: 'Categoría',
      stock_actual: 'Stock actual',
      demanda_diaria: 'Demanda diaria',
      lead_time_dias: 'Lead time (días)',
      costo_unitario: 'Costo unitario'
    },

    MAX_LEN: { sku: 30, nombre: 80, categoria: 40 },
    MAX_VALUE: { stock_actual: 10000000, demanda_diaria: 1000000, lead_time_dias: 365, costo_unitario: 1000000 },

    SAFETY_FACTORS: [0.10, 0.25, 0.50],
    HORIZONS: [15, 30, 45],
    MAX_BUDGET: 1000000000, // USD 1.000 millones

    FILTERS: ['Todos', 'Crítico', 'Reordenar', 'Saludable'],
    PO_COLUMNS: ['sku', 'nombre', 'estado', 'pedido_sugerido', 'pedido_aprobado', 'costo_unitario', 'subtotal_aprobado'],

    MAX_FILE_BYTES: 1024 * 1024, // 1 MB
    MAX_ROWS: 5000,
    MAX_ERRORS_SHOWN: 15,

    STATUS_ORDER: { 'Crítico': 0, 'Reordenar': 1, 'Saludable': 2 },

    // Distribuidora Los Andes (ficticia). Con política 25% / 30 días:
    // 3 Crítico (ACE, LEC, GAL), 2 Reordenar (DET, AZU), 3 Saludable.
    DEMO_DATA: [
      { sku: 'ACE-001', nombre: 'Aceite vegetal 1 L',           categoria: 'Abarrotes', stock_actual: 40,  demanda_diaria: 12, lead_time_dias: 5,  costo_unitario: 2.80 },
      { sku: 'ARZ-002', nombre: 'Arroz extra 5 kg',             categoria: 'Abarrotes', stock_actual: 150, demanda_diaria: 20, lead_time_dias: 4,  costo_unitario: 6.20 },
      { sku: 'DET-003', nombre: 'Detergente en polvo 2 kg',     categoria: 'Limpieza',  stock_actual: 80,  demanda_diaria: 10, lead_time_dias: 7,  costo_unitario: 4.50 },
      { sku: 'LEC-004', nombre: 'Leche evaporada 400 g',        categoria: 'Lácteos',   stock_actual: 25,  demanda_diaria: 30, lead_time_dias: 3,  costo_unitario: 0.95 },
      { sku: 'PAP-005', nombre: 'Papel higiénico x4',           categoria: 'Limpieza',  stock_actual: 500, demanda_diaria: 15, lead_time_dias: 6,  costo_unitario: 1.70 },
      { sku: 'AZU-006', nombre: 'Azúcar rubia 1 kg',            categoria: 'Abarrotes', stock_actual: 110, demanda_diaria: 18, lead_time_dias: 5,  costo_unitario: 1.10 },
      { sku: 'GAL-007', nombre: 'Galletas surtidas 300 g',      categoria: 'Snacks',    stock_actual: 0,   demanda_diaria: 8,  lead_time_dias: 10, costo_unitario: 1.35 },
      { sku: 'AGU-008', nombre: 'Agua mineral sin gas 625 ml',  categoria: 'Bebidas',   stock_actual: 600, demanda_diaria: 40, lead_time_dias: 2,  costo_unitario: 0.40 }
    ]
  });

  /* ======================================================================
   * Utils: números estrictos, redondeos seguros y formato
   * ==================================================================== */
  const Utils = {
    /** Acepta solo "123", "12.5", ".5", "+3", "-2". Rechaza "12,5", "1e3", "abc", "". */
    parseStrictNumber(raw) {
      const s = raw === null || raw === undefined ? '' : String(raw).trim();
      if (s === '') return { ok: false, reason: 'empty' };
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(s)) return { ok: false, reason: 'nan' };
      const n = Number(s);
      if (!Number.isFinite(n)) return { ok: false, reason: 'nan' };
      return { ok: true, value: n };
    },

    /** Math.ceil tolerante a errores de coma flotante (p. ej. 0.1*70 = 7.000000000000001). */
    ceilSafe(v) {
      return Math.ceil(Math.round(v * 1e6) / 1e6);
    },

    round(v, decimals) {
      const f = Math.pow(10, decimals);
      return Math.round((v + Number.EPSILON) * f) / f;
    },

    /** Devuelve 0 si el valor no es finito (red de seguridad final: nunca NaN/Infinity en pantalla). */
    finite(v) {
      return Number.isFinite(v) ? v : 0;
    },

    fmtInt: new Intl.NumberFormat('es-PE', { maximumFractionDigits: 0 }),
    fmtDec: new Intl.NumberFormat('es-PE', { maximumFractionDigits: 2 }),
    fmt1: new Intl.NumberFormat('es-PE', { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
    fmtUSD: new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }),

    preview(raw) {
      const s = String(raw === undefined || raw === null ? '' : raw).trim();
      return s.length > 24 ? s.slice(0, 24) + '…' : s;
    },

    normSku(sku) {
      return String(sku).trim().toUpperCase();
    }
  };

  /* ======================================================================
   * Validator: misma regla para formulario, CSV y lote ficticio
   * ==================================================================== */
  const Validator = {
    /**
     * @param {Object} raw  valores tal como llegan (strings o números)
     * @param {Set<string>} takenSkus  SKUs ya usados (normalizados)
     * @returns {{ product: Object|null, errors: Array<{field:string, message:string}> }}
     */
    validateProduct(raw, takenSkus) {
      const errors = [];
      const L = Config.LABELS;
      const out = {};

      // Campos de texto obligatorios
      ['sku', 'nombre', 'categoria'].forEach((field) => {
        const v = raw[field] === undefined || raw[field] === null ? '' : String(raw[field]).trim();
        if (v === '') {
          errors.push({ field, message: `${L[field]}: el campo está vacío.` });
        } else if (v.length > Config.MAX_LEN[field]) {
          errors.push({ field, message: `${L[field]}: máximo ${Config.MAX_LEN[field]} caracteres (tiene ${v.length}).` });
        } else {
          out[field] = v;
        }
      });

      if (out.sku) {
        out.sku = Utils.normSku(out.sku);
        if (takenSkus && takenSkus.has(out.sku)) {
          errors.push({ field: 'sku', message: `SKU: "${out.sku}" está duplicado.` });
        }
      }

      // Campos numéricos
      const num = (field, rule, ruleMsg) => {
        const r = Utils.parseStrictNumber(raw[field]);
        if (!r.ok) {
          errors.push({
            field,
            message: r.reason === 'empty'
              ? `${L[field]}: el campo está vacío.`
              : `${L[field]}: "${Utils.preview(raw[field])}" no es un número válido (usa punto decimal, p. ej. 12.5).`
          });
          return;
        }
        if (!rule(r.value)) {
          errors.push({ field, message: `${L[field]}: ${ruleMsg} (recibido ${Utils.preview(raw[field])}).` });
          return;
        }
        if (r.value > Config.MAX_VALUE[field]) {
          errors.push({ field, message: `${L[field]}: el valor máximo permitido es ${Utils.fmtInt.format(Config.MAX_VALUE[field])}.` });
          return;
        }
        out[field] = r.value;
      };

      num('stock_actual',   (v) => v >= 0,                        'no puede ser negativo (debe ser ≥ 0)');
      num('demanda_diaria', (v) => v > 0,                         'debe ser mayor que 0');
      num('lead_time_dias', (v) => Number.isInteger(v) && v >= 1, 'debe ser un número entero ≥ 1');
      num('costo_unitario', (v) => v > 0,                         'debe ser mayor que 0');

      return { product: errors.length ? null : out, errors };
    },

    /**
     * @param budgetRaw  texto del campo presupuesto ('' o espacios = sin límite → budget: null)
     * @returns {{ policy: {factor, horizon, budget:number|null}|null, errors: string[], budgetInvalid: boolean }}
     */
    validatePolicy(factorRaw, horizonRaw, budgetRaw) {
      const factor = Number(factorRaw);
      const horizon = Number(horizonRaw);
      const errors = [];
      let budgetInvalid = false;
      if (!Config.SAFETY_FACTORS.includes(factor)) errors.push('Nivel de stock de seguridad no válido. Elige 10%, 25% o 50%.');
      if (!Config.HORIZONS.includes(horizon)) errors.push('Horizonte de cobertura no válido. Elige 15, 30 o 45 días.');

      let budget = null;
      const label = 'Presupuesto máximo disponible';
      const r = Utils.parseStrictNumber(budgetRaw);
      if (!r.ok && r.reason === 'nan') {
        errors.push(`${label}: "${Utils.preview(budgetRaw)}" no es un número válido (usa punto decimal, p. ej. 1500.50, o déjalo vacío para no tener límite).`);
        budgetInvalid = true;
      } else if (r.ok && r.value <= 0) {
        errors.push(`${label}: debe ser mayor que 0 (recibido ${Utils.preview(budgetRaw)}). Déjalo vacío para no tener límite.`);
        budgetInvalid = true;
      } else if (r.ok && r.value > Config.MAX_BUDGET) {
        errors.push(`${label}: el valor máximo permitido es ${Utils.fmtUSD.format(Config.MAX_BUDGET)}.`);
        budgetInvalid = true;
      } else if (r.ok) {
        budget = Utils.round(r.value, 2);
        if (budget <= 0) { // p. ej. "0.001" se redondea a 0 centavos
          errors.push(`${label}: debe ser al menos 0.01 USD (recibido ${Utils.preview(budgetRaw)}).`);
          budgetInvalid = true;
        }
      } // r.reason === 'empty' → sin límite

      return { policy: errors.length ? null : { factor, horizon, budget }, errors, budgetInvalid };
    }
  };

  /* ======================================================================
   * CsvParser: RFC 4180 básico (comillas, "" escapadas, CRLF, BOM, ; o ,)
   * ==================================================================== */
  const CsvParser = {
    detectDelimiter(text) {
      const firstLine = text.split(/\r?\n/, 1)[0] || '';
      const commas = (firstLine.match(/,/g) || []).length;
      const semis = (firstLine.match(/;/g) || []).length;
      return semis > commas ? ';' : ',';
    },

    /** @returns {Array<{line:number, cells:string[]}>} */
    parse(text) {
      const delim = this.detectDelimiter(text);
      const rows = [];
      let row = [];
      let field = '';
      let inQuotes = false;
      let line = 1;
      let rowStart = 1;

      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inQuotes) {
          if (c === '"') {
            if (text[i + 1] === '"') { field += '"'; i++; }
            else inQuotes = false;
          } else {
            if (c === '\n') line++;
            field += c;
          }
          continue;
        }
        if (c === '"') { inQuotes = true; }
        else if (c === delim) { row.push(field); field = ''; }
        else if (c === '\r') { /* ignorar, se maneja con \n */ }
        else if (c === '\n') {
          row.push(field);
          rows.push({ line: rowStart, cells: row });
          row = []; field = ''; line++; rowStart = line;
        } else { field += c; }
      }
      if (inQuotes) {
        throw new Error(`Comillas sin cerrar a partir de la fila ${rowStart}.`);
      }
      if (field !== '' || row.length) {
        row.push(field);
        rows.push({ line: rowStart, cells: row });
      }
      // Quitar filas totalmente vacías
      return rows.filter((r) => r.cells.some((c) => c.trim() !== ''));
    },

    /**
     * Convierte el texto CSV en productos validados.
     * Estricto: si hay cualquier error, no se importa nada.
     */
    toProducts(text) {
      const errors = [];
      const clean = String(text).replace(/^﻿/, '');
      if (clean.trim() === '') return { products: [], errors: ['El archivo está vacío.'] };

      let rows;
      try { rows = this.parse(clean); }
      catch (e) { return { products: [], errors: [e.message] }; }

      const header = rows[0].cells.map((h) => h.trim().toLowerCase());
      const missing = Config.COLUMNS.filter((c) => !header.includes(c));
      if (missing.length) {
        return {
          products: [],
          errors: [
            `Encabezado inválido. Faltan las columnas: ${missing.join(', ')}.`,
            `Encabezado esperado: ${Config.COLUMNS.join(',')}`
          ]
        };
      }
      const dupCols = header.filter((h, i) => h && header.indexOf(h) !== i);
      if (dupCols.length) {
        return { products: [], errors: [`Encabezado inválido. Columnas repetidas: ${[...new Set(dupCols)].join(', ')}.`] };
      }

      const dataRows = rows.slice(1);
      if (!dataRows.length) return { products: [], errors: ['El archivo solo tiene encabezado; no contiene filas de datos.'] };
      if (dataRows.length > Config.MAX_ROWS) {
        return { products: [], errors: [`El archivo tiene ${dataRows.length} filas; el máximo es ${Config.MAX_ROWS}.`] };
      }

      const idx = {};
      Config.COLUMNS.forEach((c) => { idx[c] = header.indexOf(c); });

      const seen = new Set();
      const products = [];
      dataRows.forEach(({ line, cells }) => {
        if (cells.length !== header.length) {
          errors.push(`Fila ${line}: se esperaban ${header.length} columnas y se encontraron ${cells.length}.`);
          return;
        }
        const raw = {};
        Config.COLUMNS.forEach((c) => { raw[c] = cells[idx[c]]; });
        const { product, errors: rowErrors } = Validator.validateProduct(raw, seen);
        const skuTag = raw.sku && String(raw.sku).trim() ? ` (SKU ${Utils.preview(Utils.normSku(raw.sku))})` : '';
        if (rowErrors.length) {
          rowErrors.forEach((e) => errors.push(`Fila ${line}${skuTag} — ${e.message}`));
        }
        // Registrar SKU aunque la fila tenga otros errores, para detectar duplicados posteriores
        if (raw.sku && String(raw.sku).trim()) seen.add(Utils.normSku(raw.sku));
        if (product) products.push(product);
      });

      return errors.length ? { products: [], errors } : { products, errors: [] };
    }
  };

  /* ======================================================================
   * Engine: cálculos de reposición (funciones puras)
   * ==================================================================== */
  const Engine = {
    computeRow(p, policy) {
      const consumoLT = p.demanda_diaria * p.lead_time_dias;
      const ss = Utils.ceilSafe(consumoLT * policy.factor);
      const rop = Utils.ceilSafe(consumoLT + ss);
      // demanda_diaria > 0 está garantizado por el validador; finite() es red de seguridad.
      const cobertura = Utils.finite(Utils.round(p.stock_actual / p.demanda_diaria, 1));

      let estado;
      if (p.stock_actual <= consumoLT) estado = 'Crítico';
      else if (p.stock_actual <= rop) estado = 'Reordenar';
      else estado = 'Saludable';

      // "dias_cobertura" del pedido = horizonte de cobertura objetivo de la política.
      let pedido = 0;
      if (p.stock_actual <= rop) {
        const bruto = Utils.ceilSafe(p.demanda_diaria * policy.horizon) + ss - p.stock_actual;
        pedido = Math.max(0, Utils.ceilSafe(bruto)); // unidades enteras aunque el stock tenga decimales
      }
      const costo = Utils.round(pedido * p.costo_unitario, 2);

      return {
        ...p,
        consumoLT: Utils.finite(Utils.round(consumoLT, 2)),
        ss: Utils.finite(ss),
        rop: Utils.finite(rop),
        cobertura,
        estado,
        pedido: Utils.finite(pedido),
        costo: Utils.finite(costo)
      };
    },

    simulate(products, policy) {
      const sorted = products
        .map((p) => this.computeRow(p, policy))
        .sort((a, b) =>
          Config.STATUS_ORDER[a.estado] - Config.STATUS_ORDER[b.estado] ||
          a.cobertura - b.cobertura ||
          b.costo - a.costo ||
          a.sku.localeCompare(b.sku)
        );
      return this.applyBudget(sorted, policy.budget);
    },

    /**
     * Asigna el presupuesto respetando el orden de urgencia ya calculado.
     * Sin presupuesto, o si la inversión ideal cabe en él, se aprueba el pedido completo.
     * Si no: aprobado = min(pedido, floor(saldo / costo_unitario)), descontando del saldo.
     * El saldo se lleva en centavos enteros para evitar errores de coma flotante.
     */
    applyBudget(sortedResults, budget) {
      const idealCents = sortedResults.reduce((s, r) => s + Math.round(r.costo * 100), 0);
      const limited = budget !== null && budget !== undefined && idealCents > Math.round(budget * 100);
      let restCents = limited ? Math.round(budget * 100) : Infinity;

      return sortedResults.map((r) => {
        let aprobado = r.pedido;
        if (limited) {
          const unitCents = r.costo_unitario * 100; // puede tener fracciones de centavo
          const affordable = Math.floor(Math.round((restCents / unitCents) * 1e6) / 1e6);
          aprobado = Math.max(0, Math.min(r.pedido, affordable));
          // Restar el costo exacto (sin redondear) y redondear el saldo a centavos hacia abajo
          restCents = Math.max(0, Math.floor(Math.round((restCents - aprobado * unitCents) * 1e6) / 1e6));
        }
        const subtotal = Utils.round(aprobado * r.costo_unitario, 2);
        return {
          ...r,
          aprobado: Utils.finite(aprobado),
          subtotal: Utils.finite(subtotal),
          diferido: Utils.finite(r.pedido - aprobado)
        };
      });
    },

    summarize(results, budget) {
      const sum = (key) => results.reduce((s, r) => s + r[key], 0);
      const idealInv = Utils.round(results.reduce((s, r) => s + Math.round(r.costo * 100), 0) / 100, 2);
      const aprobInv = Utils.round(results.reduce((s, r) => s + Math.round(r.subtotal * 100), 0) / 100, 2);
      const hasBudget = budget !== null && budget !== undefined;
      return {
        skus: results.length,
        criticos: results.filter((r) => r.estado === 'Crítico').length,
        unidades: sum('pedido'),              // ideal (v1.0)
        inversion: idealInv,                   // ideal (v1.0)
        unidadesAprobadas: sum('aprobado'),
        inversionAprobada: aprobInv,
        unidadesDiferidas: sum('diferido'),
        skusDiferidos: results.filter((r) => r.diferido > 0).length,
        budget: hasBudget ? budget : null,
        limited: hasBudget && idealInv > budget,
        saldo: hasBudget ? Utils.round(Math.max(0, budget - aprobInv), 2) : null,
        usoPct: hasBudget ? Utils.round(Math.min(100, (aprobInv / budget) * 100), 1) : null
      };
    },

    countByStatus(results) {
      const c = { 'Todos': results.length, 'Crítico': 0, 'Reordenar': 0, 'Saludable': 0 };
      results.forEach((r) => { c[r.estado] += 1; });
      return c;
    }
  };

  /* ======================================================================
   * PurchaseOrder: CSV de la orden de compra
   * ==================================================================== */
  const PurchaseOrder = {
    /** Escapa un campo CSV y neutraliza fórmulas (=, +, -, @) para Excel/Sheets. */
    cell(value, isText) {
      let s = String(value);
      if (isText && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    },

    rows(results) {
      return results.filter((r) => r.aprobado > 0);
    },

    toCsv(results) {
      const lines = [Config.PO_COLUMNS.join(',')];
      this.rows(results).forEach((r) => {
        lines.push([
          this.cell(r.sku, true),
          this.cell(r.nombre, true),
          this.cell(r.estado, true),
          r.pedido,
          r.aprobado,
          r.costo_unitario,
          r.subtotal.toFixed(2)
        ].join(','));
      });
      return lines.join('\r\n') + '\r\n';
    }
  };

  /* ======================================================================
   * State
   * ==================================================================== */
  const State = {
    products: [],
    results: null,     // null = sin resultados visibles
    simulated: false,  // true tras "Ejecutar simulación": los cambios recalculan en vivo
    policy: null,      // última política aplicada
    filter: 'Todos',
    takenSkus() { return new Set(this.products.map((p) => p.sku)); }
  };

  /* ======================================================================
   * UI
   * ==================================================================== */
  const $ = (id) => document.getElementById(id);

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach((k) => {
        if (k === 'text') node.textContent = props[k];
        else if (k === 'className') node.className = props[k];
        else if (k === 'dataset') Object.assign(node.dataset, props[k]);
        else node.setAttribute(k, props[k]);
      });
    }
    (children || []).forEach((c) => node.appendChild(c));
    return node;
  }

  const Banner = {
    show(type, title, messages) {
      const box = $('banner');
      const list = $('banner-list');
      const msgs = messages || [];
      box.className = `banner banner-${type}`;
      box.setAttribute('role', type === 'error' ? 'alert' : 'status');
      box.setAttribute('aria-live', type === 'error' ? 'assertive' : 'polite');
      $('banner-title').textContent = title;
      list.textContent = '';
      msgs.slice(0, Config.MAX_ERRORS_SHOWN).forEach((m) => list.appendChild(el('li', { text: m })));
      if (msgs.length > Config.MAX_ERRORS_SHOWN) {
        list.appendChild(el('li', { text: `…y ${msgs.length - Config.MAX_ERRORS_SHOWN} error(es) más.` }));
      }
      box.hidden = false;
      if (type === 'error') {
        box.scrollIntoView({ behavior: 'smooth', block: 'start' });
        box.focus({ preventScroll: true });
      }
    },
    hide() { $('banner').hidden = true; }
  };

  function getPolicy() {
    const input = $('inp-budget');
    const v = Validator.validatePolicy($('sel-ss').value, $('sel-horizonte').value, input.value);
    if (v.budgetInvalid) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    return v;
  }

  function removeButton(sku) {
    const b = el('button', {
      type: 'button',
      className: 'btn-icon',
      'aria-label': `Quitar ${sku}`,
      title: `Quitar ${sku}`,
      text: 'Quitar'
    });
    b.dataset.remove = sku;
    return b;
  }

  function renderInventory() {
    const body = $('inv-body');
    body.textContent = '';
    $('inv-count').textContent = `(${State.products.length})`;
    $('btn-clear').disabled = State.products.length === 0;

    if (!State.products.length) {
      body.appendChild(el('tr', null, [
        el('td', { colspan: '8', className: 'empty', text: 'No hay productos cargados. Usa el lote ficticio, importa un CSV o agrega un producto.' })
      ]));
      return;
    }
    State.products.forEach((p) => {
      body.appendChild(el('tr', null, [
        el('td', { className: 'mono', text: p.sku }),
        el('td', { className: 'wrap', text: p.nombre }),
        el('td', { text: p.categoria }),
        el('td', { className: 'num', text: Utils.fmtDec.format(p.stock_actual) }),
        el('td', { className: 'num', text: Utils.fmtDec.format(p.demanda_diaria) }),
        el('td', { className: 'num', text: `${p.lead_time_dias} d` }),
        el('td', { className: 'num', text: Utils.fmtUSD.format(p.costo_unitario) }),
        el('td', null, [removeButton(p.sku)])
      ]));
    });
  }

  const statusClass = (estado) => (estado === 'Crítico' ? 'critico' : estado === 'Reordenar' ? 'reordenar' : 'saludable');

  function renderKpis(k) {
    $('kpi-skus').textContent = Utils.fmtInt.format(k.skus);
    $('kpi-criticos').textContent = Utils.fmtInt.format(k.criticos);
    $('kpi-unidades').textContent = Utils.fmtInt.format(k.unidadesAprobadas);
    $('kpi-inversion').textContent = Utils.fmtUSD.format(k.inversionAprobada);

    $('kpi-unidades-sub').textContent =
      `Ideal: ${Utils.fmtInt.format(k.unidades)}` +
      (k.unidadesDiferidas > 0 ? ` · Diferidas: ${Utils.fmtInt.format(k.unidadesDiferidas)}` : '');
    $('kpi-inversion-sub').textContent =
      `Ideal: ${Utils.fmtUSD.format(k.inversion)}` +
      (k.budget !== null ? ` · Tope: ${Utils.fmtUSD.format(k.budget)}` : '');
  }

  function renderBudget(k) {
    const box = $('budget-summary');
    const status = $('budget-status');
    const grid = $('budget-grid');
    const bar = $('budget-bar');
    grid.textContent = '';

    const items = [];
    if (k.budget === null) {
      box.className = 'budget';
      status.textContent = 'Sin tope de presupuesto: se aprueba el pedido ideal completo.';
      bar.hidden = true;
      items.push(['Inversión ideal = aprobada', Utils.fmtUSD.format(k.inversion)]);
      items.push(['Unidades ideales = aprobadas', Utils.fmtInt.format(k.unidades)]);
    } else {
      box.className = k.limited ? 'budget budget-limited' : 'budget budget-ok';
      status.textContent = k.limited
        ? `La inversión ideal (${Utils.fmtUSD.format(k.inversion)}) supera el presupuesto (${Utils.fmtUSD.format(k.budget)}): ` +
          'el pedido se ajustó asignando el saldo por urgencia (Crítico → Reordenar, menor cobertura primero).'
        : `El presupuesto (${Utils.fmtUSD.format(k.budget)}) cubre la inversión ideal: se aprueba el pedido completo.`;
      bar.hidden = false;
      bar.setAttribute('aria-valuenow', String(k.usoPct));
      $('budget-bar-fill').style.width = `${k.usoPct}%`;

      items.push(['Presupuesto máximo', Utils.fmtUSD.format(k.budget)]);
      items.push(['Inversión ideal', Utils.fmtUSD.format(k.inversion)]);
      items.push(['Presupuesto usado', `${Utils.fmtUSD.format(k.inversionAprobada)} (${Utils.fmt1.format(k.usoPct)}%)`]);
      items.push(['Saldo sobrante', Utils.fmtUSD.format(k.saldo)]);
      items.push(['Unidades ideales', Utils.fmtInt.format(k.unidades)]);
      items.push(['Unidades aprobadas', Utils.fmtInt.format(k.unidadesAprobadas)]);
      items.push(['Unidades diferidas', k.unidadesDiferidas > 0
        ? `${Utils.fmtInt.format(k.unidadesDiferidas)} en ${k.skusDiferidos} SKU(s)`
        : '0']);
    }
    items.forEach(([label, value]) => {
      grid.appendChild(el('div', { className: 'budget-item' }, [
        el('dt', { text: label }),
        el('dd', { text: value })
      ]));
    });
  }

  function renderFilters() {
    const counts = Engine.countByStatus(State.results);
    document.querySelectorAll('#filters [data-filter]').forEach((btn) => {
      const f = btn.dataset.filter;
      btn.setAttribute('aria-pressed', String(f === State.filter));
      btn.querySelector('.chip-count').textContent = String(counts[f]);
    });
  }

  function renderTable() {
    const body = $('res-body');
    body.textContent = '';
    const rows = State.filter === 'Todos'
      ? State.results
      : State.results.filter((r) => r.estado === State.filter);

    if (!rows.length) {
      body.appendChild(el('tr', null, [
        el('td', { colspan: '13', className: 'empty', text: `No hay SKUs en estado ${State.filter}.` })
      ]));
      return;
    }

    rows.forEach((r) => {
      const cls = statusClass(r.estado);
      const td = (label, text, className) => el('td', { 'data-label': label, text, className: className || '' });
      const estadoTd = el('td', { 'data-label': 'Estado' }, [el('span', { className: `estado estado-${cls}`, text: r.estado })]);
      const aprobadoBox = el('div', null, [el('span', { className: 'strong', text: Utils.fmtInt.format(r.aprobado) })]);
      if (r.diferido > 0) {
        aprobadoBox.appendChild(el('span', { className: 'deferred', text: `−${Utils.fmtInt.format(r.diferido)} diferidas` }));
      }
      const aprobadoTd = el('td', { 'data-label': 'Pedido aprobado', className: 'num' }, [aprobadoBox]);
      const actionTd = el('td', { 'data-label': 'Acciones' }, [removeButton(r.sku)]);

      body.appendChild(el('tr', { className: `row-${cls}` }, [
        estadoTd,
        td('SKU', r.sku, 'mono'),
        td('Nombre', r.nombre, 'wrap'),
        td('Stock', Utils.fmtDec.format(r.stock_actual), 'num'),
        td('Consumo LT', Utils.fmtDec.format(r.consumoLT), 'num'),
        td('SS', Utils.fmtInt.format(r.ss), 'num'),
        td('ROP', Utils.fmtInt.format(r.rop), 'num'),
        td('Cobertura (días)', Utils.fmt1.format(r.cobertura), 'num'),
        td('Pedido sugerido', Utils.fmtInt.format(r.pedido), 'num'),
        aprobadoTd,
        td('Costo ideal', Utils.fmtUSD.format(r.costo), 'num'),
        td('Subtotal aprobado', Utils.fmtUSD.format(r.subtotal), 'num strong'),
        actionTd
      ]));
    });
  }

  function renderResults() {
    const section = $('results');
    if (!State.results || !State.policy) { section.hidden = true; return; }
    section.hidden = false;

    const policy = State.policy;
    const k = Engine.summarize(State.results, policy.budget);
    renderKpis(k);
    renderBudget(k);
    renderFilters();
    renderTable();

    $('policy-caption').textContent =
      `Política aplicada: stock de seguridad ${Math.round(policy.factor * 100)}% del consumo en lead time · ` +
      `horizonte de cobertura ${policy.horizon} días · presupuesto ` +
      (policy.budget === null ? 'sin límite' : `máx. ${Utils.fmtUSD.format(policy.budget)}`) +
      '. Ordenado por urgencia (Crítico → Reordenar → Saludable).';
  }

  function runSimulation(policy) {
    State.policy = policy;
    State.results = Engine.simulate(State.products, policy);
    renderResults();
  }

  /**
   * Recalcula si ya hubo una simulación (al quitar filas, agregar o cambiar política).
   * Con política inválida los resultados se ocultan para no mostrar datos que no corresponden.
   */
  function refreshResults() {
    if (!State.simulated) return true;
    if (!State.products.length) {
      State.results = null; State.simulated = false; renderResults();
      return true;
    }
    const { policy, errors } = getPolicy();
    if (!policy) {
      State.results = null;
      renderResults();
      Banner.show('error', 'Política inválida: los resultados se ocultaron hasta que la corrijas.', errors);
      return false;
    }
    runSimulation(policy);
    return true;
  }

  function setProducts(list) {
    State.products = list;
    State.results = null; // nuevo conjunto de datos → nueva simulación
    State.simulated = false;
    State.filter = 'Todos';
    renderInventory();
    renderResults();
  }

  /* ---------- Handlers ---------- */

  function onLoadDemo() {
    const taken = new Set();
    const list = [];
    const errors = [];
    Config.DEMO_DATA.forEach((raw) => {
      const r = Validator.validateProduct(raw, taken);
      if (r.product) { list.push(r.product); taken.add(r.product.sku); }
      else errors.push(...r.errors.map((e) => e.message));
    });
    if (errors.length) { Banner.show('error', 'El lote ficticio contiene datos inválidos', errors); return; }
    const replaced = State.products.length > 0;
    setProducts(list);
    Banner.show('success', `Lote ficticio cargado: ${list.length} SKUs.`,
      replaced ? ['Se reemplazó el listado anterior.'] : []);
  }

  function onCsvChange(ev) {
    const input = ev.target;
    const file = input.files && input.files[0];
    if (!file) return;

    const reset = () => { input.value = ''; }; // permite volver a elegir el mismo archivo
    if (!/\.csv$/i.test(file.name)) {
      Banner.show('error', 'Archivo no válido', [`"${file.name}" no es un archivo .csv.`]);
      return reset();
    }
    if (file.size === 0) {
      Banner.show('error', 'Archivo no válido', [`"${file.name}" está vacío.`]);
      return reset();
    }
    if (file.size > Config.MAX_FILE_BYTES) {
      Banner.show('error', 'Archivo no válido', [`"${file.name}" supera el tamaño máximo de 1 MB.`]);
      return reset();
    }

    const reader = new FileReader();
    reader.onload = () => {
      const { products, errors } = CsvParser.toProducts(reader.result);
      if (errors.length) {
        Banner.show('error', `No se importó "${file.name}": se encontraron ${errors.length} error(es). Corrige el archivo y vuelve a intentarlo.`, errors);
      } else {
        const replaced = State.products.length > 0;
        setProducts(products);
        Banner.show('success', `CSV importado: ${products.length} SKUs desde "${file.name}".`,
          replaced ? ['Se reemplazó el listado anterior.'] : []);
      }
      reset();
    };
    reader.onerror = () => {
      Banner.show('error', 'No se pudo leer el archivo', [`Error al leer "${file.name}".`]);
      reset();
    };
    reader.readAsText(file, 'UTF-8');
  }

  function onFormSubmit(ev) {
    ev.preventDefault();
    const form = ev.target;
    const raw = {};
    Config.COLUMNS.forEach((c) => { raw[c] = form.elements[c].value; });

    Config.COLUMNS.forEach((c) => form.elements[c].removeAttribute('aria-invalid'));
    const { product, errors } = Validator.validateProduct(raw, State.takenSkus());

    if (errors.length) {
      const fields = new Set(errors.map((e) => e.field));
      fields.forEach((f) => form.elements[f].setAttribute('aria-invalid', 'true'));
      Banner.show('error', 'Revisa el formulario: el producto no se agregó.', errors.map((e) => e.message));
      form.elements[errors[0].field].focus({ preventScroll: true });
      return;
    }

    State.products.push(product);
    renderInventory();
    const ok = refreshResults();
    form.reset();
    form.elements.sku.focus();
    if (ok) {
      Banner.show('success', `Producto ${product.sku} agregado al listado.`,
        State.results ? ['La simulación se recalculó automáticamente.'] : []);
    }
  }

  function onRun() {
    if (!State.products.length) {
      Banner.show('error', 'No hay datos para simular.', [
        'Carga el lote ficticio, importa un archivo CSV o agrega al menos un producto con el formulario.'
      ]);
      return;
    }
    const { policy, errors } = getPolicy();
    if (!policy) {
      Banner.show('error', 'Política inválida: la simulación no se ejecutó.', errors);
      if (errors.length && $('inp-budget').getAttribute('aria-invalid') === 'true') $('inp-budget').focus({ preventScroll: true });
      return;
    }

    State.simulated = true;
    runSimulation(policy);
    const k = Engine.summarize(State.results, policy.budget);
    const extra = [];
    if (k.limited) {
      extra.push(`Presupuesto insuficiente: se aprobaron ${Utils.fmtUSD.format(k.inversionAprobada)} de ${Utils.fmtUSD.format(k.inversion)} ideales; ` +
        `${Utils.fmtInt.format(k.unidadesDiferidas)} unidades diferidas en ${k.skusDiferidos} SKU(s).`);
    } else if (k.budget !== null) {
      extra.push(`El presupuesto cubre la inversión ideal; saldo sobrante ${Utils.fmtUSD.format(k.saldo)}.`);
    }
    Banner.show('success', `Simulación completada: ${k.skus} SKUs evaluados, ${k.criticos} en estado Crítico.`, extra);
    $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function onRemove(ev) {
    const btn = ev.target.closest('button[data-remove]');
    if (!btn) return;
    const sku = btn.dataset.remove;
    State.products = State.products.filter((p) => p.sku !== sku);
    renderInventory();
    if (refreshResults()) {
      Banner.show('info', `SKU ${sku} quitado del listado.`,
        State.results ? ['KPIs, presupuesto y tabla recalculados.'] : []);
    }
  }

  /** Cambio en selectores o presupuesto: valida al instante y recalcula si ya se simuló. */
  function onPolicyChange() {
    if (State.simulated) {
      if (refreshResults()) Banner.hide();
      return;
    }
    const { policy, errors } = getPolicy();
    if (!policy) Banner.show('error', 'Política inválida', errors);
  }

  function onFilterClick(ev) {
    const btn = ev.target.closest('button[data-filter]');
    if (!btn || !State.results) return;
    const f = btn.dataset.filter;
    if (!Config.FILTERS.includes(f)) return;
    State.filter = f;
    renderFilters();
    renderTable();
  }

  function onExport() {
    if (!State.results) {
      Banner.show('error', 'No hay resultados para exportar.', ['Ejecuta primero la simulación de reposición.']);
      return;
    }
    const rows = PurchaseOrder.rows(State.results);
    if (!rows.length) {
      Banner.show('error', 'No hay SKUs con pedido aprobado mayor que 0.', [
        'La orden de compra solo incluye SKUs con pedido aprobado > 0. Revisa el presupuesto o los datos cargados.'
      ]);
      return;
    }
    const csv = '﻿' + PurchaseOrder.toCsv(State.results); // BOM: Excel reconoce UTF-8 (tildes)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const a = el('a', { href: url, download: `orden-compra-stockflow-${stamp}.csv` });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);

    const units = rows.reduce((s, r) => s + r.aprobado, 0);
    const total = Utils.round(rows.reduce((s, r) => s + Math.round(r.subtotal * 100), 0) / 100, 2);
    Banner.show('success', `Orden de compra exportada: ${rows.length} SKU(s), ${Utils.fmtInt.format(units)} unidades, ${Utils.fmtUSD.format(total)}.`,
      State.filter !== 'Todos' ? ['Incluye todos los SKUs con pedido aprobado > 0, sin importar el filtro activo.'] : []);
  }

  function onClear() {
    if (!State.products.length) return;
    setProducts([]);
    Banner.show('info', 'Listado vaciado.');
  }

  function clearFieldError(ev) {
    if (ev.target.matches('input[aria-invalid="true"]')) ev.target.removeAttribute('aria-invalid');
  }

  function init() {
    $('btn-demo').addEventListener('click', onLoadDemo);
    $('csv-input').addEventListener('change', onCsvChange);
    $('product-form').addEventListener('submit', onFormSubmit);
    $('product-form').addEventListener('input', clearFieldError);
    $('btn-run').addEventListener('click', onRun);
    $('btn-clear').addEventListener('click', onClear);
    $('inv-body').addEventListener('click', onRemove);
    $('res-body').addEventListener('click', onRemove);
    $('sel-ss').addEventListener('change', onPolicyChange);
    $('sel-horizonte').addEventListener('change', onPolicyChange);
    $('inp-budget').addEventListener('change', onPolicyChange);
    $('inp-budget').addEventListener('input', clearFieldError);
    $('policy-form').addEventListener('submit', (ev) => { ev.preventDefault(); onPolicyChange(); });
    $('filters').addEventListener('click', onFilterClick);
    $('btn-export').addEventListener('click', onExport);
    $('banner-close').addEventListener('click', Banner.hide);
    renderInventory();
  }

  // Exponer módulos puros para pruebas desde la consola (sin afectar la app).
  window.StockFlow = Object.freeze({ Config, Utils, Validator, CsvParser, Engine, PurchaseOrder });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
