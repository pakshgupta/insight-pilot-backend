// Date span of a dataset, read from its time column's stored statistics.
// Uploaded data is usually historical, so anything relative ("last 7 days",
// "this month") has to be anchored to the latest date in the data, not today.

const DAY_MS = 24 * 60 * 60 * 1000;

const toDate = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
};

const isoDay = (date) => date.toISOString().split("T")[0];

export function getDateRange(metadata) {
  const timeColumn = metadata?.time_column;
  if (!timeColumn || !Array.isArray(metadata.columns)) return null;

  const column = metadata.columns.find(
    (c) => c?.originalName === timeColumn || c?.sqlName === timeColumn,
  );
  const min = toDate(column?.statistics?.min);
  const max = toDate(column?.statistics?.max);
  if (!column || !min || !max) return null;

  return {
    column: column.sqlName,
    min: isoDay(min),
    max: isoDay(max),
    minDate: min,
    maxDate: max,
    rangeInDays: Math.round((max - min) / DAY_MS),
    // Data that runs up to (roughly) today can keep "last 7 days" phrasing
    isCurrent: Date.now() - max.getTime() < 7 * DAY_MS,
  };
}

export function formatMonth(date) {
  return date.toLocaleString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

export function previousMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1));
}

export function formatDay(date) {
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}
