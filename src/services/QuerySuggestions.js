import {
  formatDay,
  formatMonth,
  getDateRange,
  previousMonth,
} from "../utils/dateRange.js";

/**
 * Generate smart query suggestions based on dataset
 */
export function generateSuggestions(metadata) {
  const suggestions = [];
  const primaryMetric = metadata.primary_metric;
  const timeColumn = metadata.time_column;

  const columns = metadata.columns || [];
  const dimensions = columns
    .filter(
      (c) => c.dataType === "CATEGORY" && c.statistics?.uniqueCount < 100,
    )
    .map((c) => c.originalName);

  // Time-based suggestions
  if (timeColumn && primaryMetric) {
    suggestions.push({
      category: "Trends",
      queries: timeSuggestions(primaryMetric, getDateRange(metadata)),
    });
  }

  // Dimension-based suggestions
  if (dimensions.length > 0 && primaryMetric) {
    const topDimension = dimensions[0];
    suggestions.push({
      category: "Breakdowns",
      queries: [
        `Top 10 ${topDimension} by ${primaryMetric}`,
        `${primaryMetric} breakdown by ${topDimension}`,
        `Which ${topDimension} has highest ${primaryMetric}?`,
      ],
    });
  }

  // Aggregation suggestions
  if (primaryMetric) {
    suggestions.push({
      category: "Summary",
      queries: [
        `What is the total ${primaryMetric}?`,
        `What is the average ${primaryMetric}?`,
        `Show ${primaryMetric} summary statistics`,
      ],
    });
  }

  return suggestions;
}

/**
 * Trend suggestions phrased around the period the data actually covers.
 * "Last 7 days" on a 2024 dataset viewed in 2026 would always return nothing.
 */
function timeSuggestions(metric, range) {
  if (!range) {
    return [`Show ${metric} trend over time`, `Show monthly ${metric}`];
  }

  if (range.isCurrent) {
    return [
      `Show ${metric} trend for last 7 days`,
      `Compare ${metric} this month vs last month`,
      `Show monthly ${metric} for this year`,
    ];
  }

  const { minDate, maxDate, rangeInDays } = range;

  // Short datasets: a daily view of the whole span is the useful trend
  if (rangeInDays <= 62) {
    return [
      `Show daily ${metric} from ${formatDay(minDate)} to ${formatDay(maxDate)}`,
      `Which day had the highest ${metric}?`,
    ];
  }

  const minYear = minDate.getUTCFullYear();
  const maxYear = maxDate.getUTCFullYear();
  const years = minYear === maxYear ? `${maxYear}` : `${minYear} to ${maxYear}`;
  const latestMonth = formatMonth(maxDate);
  const priorMonth = previousMonth(maxDate);

  const queries = [`Show monthly ${metric} trend for ${years}`];
  // Only offer the comparison if the data reaches back into the prior month
  if (minDate <= priorMonth) {
    queries.push(
      `Compare ${metric} in ${latestMonth} vs ${formatMonth(priorMonth)}`,
    );
  }
  queries.push(`Show daily ${metric} in ${latestMonth}`);
  return queries;
}
