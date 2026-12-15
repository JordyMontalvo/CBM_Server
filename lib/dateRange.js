// Filtro de fechas "desde / hasta" por días completos.
//
// El admin envía el instante exacto en que empieza y termina cada día en su
// hora local (ISO con "T"). Un panel que aún tenga la versión anterior envía
// solo "YYYY-MM-DD": ese día se toma en hora de Perú / Ecuador (UTC-5), que
// es la de la operación. Antes se tomaba en UTC y el rango quedaba corrido
// 5 horas: entraban pedidos de la noche anterior y faltaban los de la noche
// del último día.
const LOCAL_OFFSET_HOURS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

function boundary(value, isEnd) {
  if (!value) return null;
  const text = String(value).trim();

  const day = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (day) {
    const start = Date.UTC(+day[1], +day[2] - 1, +day[3], LOCAL_OFFSET_HOURS);
    return new Date(isEnd ? start + DAY_MS - 1 : start);
  }

  const date = new Date(text);
  return isNaN(date.getTime()) ? null : date;
}

// Devuelve { $gte, $lte } para Mongo, o null si no hay fechas válidas.
export function dateRangeQuery(startDate, endDate) {
  const from = boundary(startDate, false);
  const to = boundary(endDate, true);
  if (!from && !to) return null;

  const range = {};
  if (from) range.$gte = from;
  if (to) range.$lte = to;
  return range;
}
