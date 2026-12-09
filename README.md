# StockFlow v1.0

Simulador web de reposición de inventario. Está hecho solo con HTML5, CSS y JavaScript, sin dependencias ni paso de build.

## Uso

- **Local:** abre `index.html` con doble clic. Funciona con `file://` porque no usa ES modules ni `fetch`.
- **Vercel:** importa el repositorio como proyecto estático (Framework preset: *Other*). No necesita configuración.

## Cálculos por SKU

| Métrica | Fórmula |
|---|---|
| Consumo en lead time | `demanda_diaria × lead_time_dias` |
| Stock de seguridad (SS) | `ceil(consumo_LT × factor)` con factor 10 % / 25 % / 50 % |
| Punto de reorden (ROP) | `ceil(consumo_LT + SS)` |
| Días de cobertura | `stock_actual / demanda_diaria` (1 decimal) |
| Estado | Crítico si `stock ≤ consumo_LT`; Reordenar si `stock ≤ ROP`; si no, Saludable |
| Pedido sugerido | si `stock ≤ ROP`: `max(0, ceil(demanda × horizonte) + SS − stock)`; si no, 0 |
| Costo estimado | `pedido × costo_unitario` (USD) |

`horizonte` es el horizonte de cobertura objetivo de la política (15, 30 o 45 días).

## CSV

Columnas (en cualquier orden): `sku,nombre,categoria,stock_actual,demanda_diaria,lead_time_dias,costo_unitario`.
Se acepta `,` o `;` como separador y el punto como separador decimal. La importación es estricta: si una sola fila tiene errores, no se importa nada y se lista cada error indicando su fila.

- `data/inventario-ejemplo.csv`: 10 SKUs válidos.
- `data/inventario-invalido.csv`: un caso por cada tipo de error (campo vacío, SKU duplicado, stock negativo, demanda 0, lead time decimal o 0, costo 0, texto no numérico, coma decimal, fila incompleta).

## Estructura

```
index.html   Estructura semántica
styles.css   Estilos responsivos (con modo oscuro automático)
app.js       Módulos: Config, Utils, Validator, CsvParser, Engine, UI
data/        CSV de ejemplo
```
