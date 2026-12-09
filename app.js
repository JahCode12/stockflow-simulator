/*
 * StockFlow v1.0 — Simulador de reposición de inventario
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

    validatePolicy(factorRaw, horizonRaw) {
      const factor = Number(factorRaw);
      const horizon = Number(horizonRaw);
      const errors = [];
      if (!Config.SAFETY_FACTORS.includes(factor)) errors.push('Nivel de stock de seguridad no válido. Elige 10%, 25% o 50%.');
      if (!Config.HORIZONS.includes(horizon)) errors.push('Horizonte de cobertura no válido. Elige 15, 30 o 45 días.');
      return { policy: errors.length ? null : { factor, horizon }, errors };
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
      return products
        .map((p) => this.computeRow(p, policy))
        .sort((a, b) =>
          Config.STATUS_ORDER[a.estado] - Config.STATUS_ORDER[b.estado] ||
          a.cobertura - b.cobertura ||
          b.costo - a.costo ||
          a.sku.localeCompare(b.sku)
        );
    },

    summarize(results) {
      return {
        skus: results.length,
        criticos: results.filter((r) => r.estado === 'Crítico').length,
        unidades: results.reduce((s, r) => s + r.pedido, 0),
        inversion: Utils.round(results.reduce((s, r) => s + r.costo, 0), 2)
      };
    }
  };

  /* ======================================================================
   * State
   * ==================================================================== */
  const State = {
    products: [],
    results: null, // null = aún no se ha ejecutado la simulación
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
    return Validator.validatePolicy($('sel-ss').value, $('sel-horizonte').value);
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

  function renderResults(policy) {
    const section = $('results');
    if (!State.results) { section.hidden = true; return; }
    section.hidden = false;

    const k = Engine.summarize(State.results);
    $('kpi-skus').textContent = Utils.fmtInt.format(k.skus);
    $('kpi-criticos').textContent = Utils.fmtInt.format(k.criticos);
    $('kpi-unidades').textContent = Utils.fmtInt.format(k.unidades);
    $('kpi-inversion').textContent = Utils.fmtUSD.format(k.inversion);

    $('policy-caption').textContent =
      `Política aplicada: stock de seguridad ${Math.round(policy.factor * 100)}% del consumo en lead time · ` +
      `horizonte de cobertura ${policy.horizon} días. Ordenado por urgencia (Crítico → Reordenar → Saludable).`;

    const body = $('res-body');
    body.textContent = '';
    State.results.forEach((r) => {
      const cls = r.estado === 'Crítico' ? 'critico' : r.estado === 'Reordenar' ? 'reordenar' : 'saludable';
      const td = (label, text, className) => el('td', { 'data-label': label, text, className: className || '' });
      const estadoTd = el('td', { 'data-label': 'Estado' }, [el('span', { className: `estado estado-${cls}`, text: r.estado })]);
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
        td('Pedido sugerido', Utils.fmtInt.format(r.pedido), 'num strong'),
        td('Costo estimado', Utils.fmtUSD.format(r.costo), 'num'),
        actionTd
      ]));
    });
  }

  /** Recalcula si ya hubo una simulación (al quitar filas, agregar o cambiar política). */
  function refreshResults() {
    if (State.results === null) return;
    if (!State.products.length) { State.results = null; renderResults(); return; }
    const { policy, errors } = getPolicy();
    if (!policy) { Banner.show('error', 'Política inválida', errors); return; }
    State.results = Engine.simulate(State.products, policy);
    renderResults(policy);
  }

  function setProducts(list) {
    State.products = list;
    State.results = null; // nuevo conjunto de datos → nueva simulación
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
    refreshResults();
    form.reset();
    form.elements.sku.focus();
    Banner.show('success', `Producto ${product.sku} agregado al listado.`,
      State.results ? ['La simulación se recalculó automáticamente.'] : []);
  }

  function onRun() {
    if (!State.products.length) {
      Banner.show('error', 'No hay datos para simular.', [
        'Carga el lote ficticio, importa un archivo CSV o agrega al menos un producto con el formulario.'
      ]);
      return;
    }
    const { policy, errors } = getPolicy();
    if (!policy) { Banner.show('error', 'Política inválida', errors); return; }

    State.results = Engine.simulate(State.products, policy);
    renderResults(policy);
    const k = Engine.summarize(State.results);
    Banner.show('success', `Simulación completada: ${k.skus} SKUs evaluados, ${k.criticos} en estado Crítico.`);
    $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function onRemove(ev) {
    const btn = ev.target.closest('button[data-remove]');
    if (!btn) return;
    const sku = btn.dataset.remove;
    State.products = State.products.filter((p) => p.sku !== sku);
    renderInventory();
    refreshResults();
    Banner.show('info', `SKU ${sku} quitado del listado.`,
      State.results ? ['KPIs y tabla recalculados.'] : []);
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
    $('sel-ss').addEventListener('change', refreshResults);
    $('sel-horizonte').addEventListener('change', refreshResults);
    $('banner-close').addEventListener('click', Banner.hide);
    renderInventory();
  }

  // Exponer módulos puros para pruebas desde la consola (sin afectar la app).
  window.StockFlow = Object.freeze({ Config, Utils, Validator, CsvParser, Engine });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
