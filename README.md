# Cold Feet: find the customers about to leave

Drop in a customer file, in the format you already have. Cold Feet reads the columns, throws out the useless ones, builds better ones, trains a model, tests it on customers it has never seen, and gives your file back with a risk and the reasons for every customer.

It runs in the browser, so the file is never uploaded. The same engine runs from the command line for bigger files and nightly jobs. It has no dependencies.

**[Try it live](https://jay2707.github.io/cold-feet/)**

![The Cold Feet page. On the right, a crowd of small figures in ten rows, pink at the back and blue from the feet up at the front, where the risk is highest.](docs/hero.jpg)

## Use it

In the browser:

```bash
python3 -m http.server 8000 --directory web
```

Then open http://localhost:8000. It starts with a telecom sample.

On a server, with Node 20 or later:

```bash
node cli.js customers.csv --out scored.csv
```

Learn from past customers, then score this month's:

```bash
node cli.js past-customers.csv --score this-month.csv --out scored.csv
```

`node cli.js --help` lists the options.

## What it accepts

| | |
|---|---|
| **Formats** | CSV, TSV, semicolons or pipes, Excel (.xlsx), JSON, JSON lines, and any of the text ones gzipped |
| **A customer table** | One row per customer and a column that says who left, such as `Churn`, `Exited` or `Status` |
| **An event log** | One row per order, payment or visit, with a customer ID and a date. A long silence counts as leaving |
| **Details it copes with** | Decimal commas, currency signs, day-first dates, title lines above the header, old Windows encodings |

It guesses what each column is. Every guess can be changed on the page or with an option.

## What it does to the columns

- **Removes** IDs, constants, near-empty columns, free text, copies of other columns, columns that give the answer away (such as a cancellation reason), and any column that does no better than a shuffled copy of real data.
- **Builds** ratios, combinations and comparisons with similar customers, and keeps them only if they lower the error on three separate splits. From a log it builds each customer's recency, rhythm, spend and change over time.
- **Explains** every decision, with a switch to overrule it.

## How well it works

The score is how often a customer who left gets a higher risk than one who stayed (AUC). Guessing gets 0.5.

| File | Size | Cold Feet | XGBoost |
|---|---|---|---|
| Bank customers | 10,002 rows | 0.865 | 0.865 |
| Telecom customers | 7,043 rows | 0.846 | 0.849 |
| A shop's order lines, tested on a later period | 1,067,371 rows, 95 MB | 0.758 | not run |

The first two are averages over six splits, each hiding a fifth of the file from both. On telecom the gap is smaller than the variation between splits. XGBoost used every column, one-hot encoded, with early stopping. Reproduce it with `benchmark/compare.py`.

On these files, cleaning and building columns gave about the same accuracy as using everything, with fewer columns to collect. It matters most when a file holds columns that give the answer away: on a 52-column telecom table it caught all four.

A log of 22,978,755 payments (1.8 GB) took 4.4 minutes, using 2.2 GB of memory. That run is a speed test only: people on yearly plans look silent without having left.

## Limits

- It finds who is likely to leave, not who an offer would persuade. The campaign planner is a projection from your own assumptions. Run a trial before trusting it.
- The reasons show what the model uses. They are not causes.
- It learns from up to 120,000 customers. Logs above 8 million events in the browser, or 60 million on the command line, use a random part of the customers.
- It cannot know that a column was filled in after a customer left unless the name or the numbers give it away. Read the warnings.
- Personal columns such as gender or age are used if they help. Switch them off if you should not decide on them.

## Layout

| Path | What it does |
|---|---|
| `web/engine/read.js` | Reads any of the formats as a stream |
| `web/engine/columns.js` | Works out, cleans and builds columns |
| `web/engine/events.js` | Turns a log into one row per customer, without looking ahead |
| `web/engine/boost.js` | Gradient boosted trees and exact Shapley reasons |
| `web/engine/run.js` | Runs the steps, tests the model, scores the file |
| `web/` | The page: plain HTML, CSS and JavaScript, no build step |
| `cli.js` | The command line |
| `case-study/` | A hand-built XGBoost model on 1.9 million KKBox rows, and what it taught |

## Tests

```bash
node --test tests/engine.test.js
```

They cover the file formats, column cleaning, no-peeking in logs, rescoring a new file, and agreement with XGBoost's own scores and reasons.

## Credits

Samples: [Telco Customer Churn](https://github.com/IBM/telco-customer-churn-on-icp4d) by IBM (Apache 2.0, licence in `web/samples/LICENSE-telecom`, made-up customers) and [Online Retail II](https://archive.ics.uci.edu/dataset/502/online+retail+ii) by Daqing Chen, UCI Machine Learning Repository (CC BY 4.0), summed up per invoice. 3D by [three.js](https://threejs.org) (MIT).
