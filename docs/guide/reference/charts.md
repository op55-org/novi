# Chart types

<!-- Written by `pnpm docs:reference` from the code. Change what it is written from, not this page. -->

The charts of the picker, in its order. **Draws, at the least.** Each answer
listed is drawn as it is, without the others, if it has what stands in
brackets after it. Each was tried on the chart. One with more groupings or
numbers may be drawn too: the picker says beside a chart why an answer is
not. While the type is **Automatic**, Novi chooses; the last column has
examples of what each chart is chosen for.
[Choose a chart](../questions/charts.md) says when to use which.

- A category is a grouping by names, such as a status or a country.
- Rows are a table's own, before anything is summarized.
- A number that adds up is a count or a sum, or in rows an amount. Averages,
  distinct counts, and percentages do not add up.

## Tables

| Chart | Draws, at the least | Chosen by itself for |
| --- | --- | --- |
| **Table** | Any answer. | Orders, as rows; Work on the new site; 400 orders; Orders by weekday and hour |
| **Pivot table** | A number by two sets of bins; a number by two categories; a number by time and a category; text, such as the latest title, by two categories; text by time and a category. | Orders and revenue by category and status |

## Numbers

| Chart | Draws, at the least | Chosen by itself for |
| --- | --- | --- |
| **Number** | One number; rows with a number. | Revenue this year; Delivered on time |
| **Trend** | A number by month or another unit of time (2 or more periods); rows with a time and a number (one row for each time, 2 or more rows). |  |
| **Gauge** | One number; rows with a number. |  |
| **Progress** | One number; rows with a number. |  |

## Time and comparison

| Chart | Draws, at the least | Chosen by itself for |
| --- | --- | --- |
| **Line** | A number by a category (2 or more categories); a number by month or another unit of time (2 or more periods); a number by bins (2 or more bins); rows with a number and a category (one row for each category, 2 or more rows); rows with a time and a number (one row for each time, 2 or more rows). | Revenue by month; Revenue by month and category; Revenue and orders by month; Orders by day; Euro to dollar, by week |
| **Area** | A number by a category (2 or more categories); a number by month or another unit of time (2 or more periods); a number by bins (2 or more bins); rows with a number and a category (one row for each category, 2 or more rows); rows with a time and a number (one row for each time, 2 or more rows). |  |
| **Bar** | A number by a category; a number by month or another unit of time; a number by bins; rows with a number and a category (one row for each category). | Orders by status; From revenue to profit; Revenue, last year and this; Revenue by category; Checkout; Orders from each channel to each category; Items moved between shops; Revenue by category and year |
| **Row** | A number by a category; rows with a number and a category (one row for each category). | Revenue by product; Revenue by category and product; Revenue by country |
| **Combo** | Two numbers by a category; two numbers by time. |  |
| **Waterfall** | A number by a category (a number that adds up); a number by month or another unit of time (a number that adds up); a number by bins (a number that adds up); rows with a number and a category (one row for each category, a number that adds up); rows with a time and a number (one row for each time, a number that adds up). |  |
| **Calendar** | A number by day; rows with a time and a number (a number that adds up). |  |
| **Timeline** | Rows with a start, an end, and a category. |  |
| **Before and after** | Two numbers by a category; two numbers by time. |  |

## Part of a whole

| Chart | Draws, at the least | Chosen by itself for |
| --- | --- | --- |
| **Pie** | A number by a category (2 or more categories, a number that adds up, none below zero); rows with a number and a category (2 or more categories, a number that adds up, none below zero). |  |
| **Funnel** | A number by a category (none below zero); rows with a number and a category (a number that adds up or one row for each category, none below zero). |  |
| **Treemap** | A number by a category (a number that adds up, none below zero); rows with a number and a category (a number that adds up, none below zero). |  |
| **Sunburst** | A number by two categories (a number that adds up, none below zero). |  |

## Distribution and relation

| Chart | Draws, at the least | Chosen by itself for |
| --- | --- | --- |
| **Scatter** | A number by bins (3 or more bins); two numbers by a category (3 or more categories); two numbers by time (3 or more periods); rows with two numbers (3 or more rows). |  |
| **Histogram** | A number by bins (a number that adds up); rows with a number (10 or more rows). | Orders by total, in $20 bins |
| **Box plot** | Rows with a number and a category. |  |
| **Heatmap** | A number by two sets of bins; a number by two categories; a number by time and a category. |  |
| **Violin** | Rows with a number and a category. |  |
| **Density** | A number by two sets of bins (a number that adds up); rows with two numbers (3 or more rows). | Orders by total and discount, in bins |

## Flow and other

| Chart | Draws, at the least | Chosen by itself for |
| --- | --- | --- |
| **Sankey** | A number by two categories (a number that adds up). |  |
| **Network** | A number by two categories; text, such as the latest title, by two categories. |  |
| **Tree** | A number by two categories; text, such as the latest title, by two categories. |  |
| **Radar** | A number by a category (3 to 24 categories); rows with a number and a category (3 to 24 categories). |  |
| **Candlestick** | Four numbers by time: an open, a high, a low, and a close. |  |
| **Map of points** | A latitude and a longitude; rows with a latitude and a longitude. | Customers by city |
| **Map of countries** | A number by country. |  |
