# What Novi is

Novi is a business intelligence app you run yourself. It connects to the
databases you have, and people ask questions of them, chart the answers,
and share them on dashboards. A question is built by choosing, as a
sentence, or written in SQL.

![A question about orders, read as a sentence above the chart that answers it](pictures/question.png)

## What you can do with it

| | |
| --- | --- |
| Ask | [Build a question](questions/build-a-question.md) without SQL, or [write it in SQL](sql/editor.md) with variables. |
| Chart | [A chart for each kind of answer](questions/charts.md), chosen for you until you choose. A click on a value [looks closer](questions/look-into-a-value.md), down to the rows behind it, where you may build questions on the data. |
| Share | [Dashboards](dashboards/build.md) with tabs, text, and filters. [Collections](share/collections.md) say who may open what. [Email on a schedule](dashboards/subscriptions.md) and [links without sign-in](../running.md#public-links), when an administrator turns them on. |
| Decide [who sees what](share/who-sees-what.md) | [Access](admin/permissions.md) by collection and by table, down to [which rows a group sees](admin/access-examples.md). Sign-in with a password or [your organization's provider](../running.md#single-sign-on). |
| Connect | PostgreSQL, MySQL, ClickHouse, Amazon Redshift, SQLite, and [others](reference/engines.md), and [files people upload](questions/upload-a-file.md). |
| Let an agent help | [An assistant](account/agents.md) can read, ask, and draft as you, never with more than you may see. Off until an administrator turns it on. |

## Try it

You need a copy of Novi's repository, and Docker or Node on your machine.
Nothing of yours has to be connected: it comes with sample data, a small
online shop.

1. **Start it.** [Try it](../running.md#try-it) has the commands, for Docker
   and for Node, and what each needs. Leave the window open: the next step is
   in it.
2. **Open the setup link.** Novi prints it in its log, and it ends in
   `#token=` and a long code. [The first administrator](../running.md#the-first-administrator)
   shows what to look for.
3. **Make yourself the administrator.** Give your name, email, and a password,
   and choose **Create administrator**. You are in.
4. **Ask something.** [Your first question](questions/first-question.md) goes
   from the sample's orders to a chart on a dashboard.

To go on with your own data and other people, follow
[After the first sign-in](admin/first-steps.md).

## What it is not

- **Not a service.** You run it, on one machine or several. Nothing about
  your data goes to its makers.
- **Not a warehouse.** A question runs in your database when it is asked. An
  answer can be [kept for a few minutes](questions/read-an-answer.md#how-old-a-number-may-be)
  and served again to whoever may see it. Two
  kinds of data are copied, because they cannot be asked otherwise: uploaded
  files and [synced sources](admin/data-sources.md#synced-sources).
- **Not a way to change data.** It only reads.
- **Not an alarm.** It shows and sends what a question answers. It does
  not watch a number and warn you.
- **Not released yet.** There is no image to download: you build Novi from
  its repository.

## Where to go next

| You want to | Start with |
| --- | --- |
| Answer questions without SQL | [Ask your first question](questions/first-question.md) |
| Write SQL | [Write a question in SQL](sql/editor.md) |
| Set Novi up for others | [After the first sign-in](admin/first-steps.md) |
| Run Novi for a company | [Running Novi](../running.md) |
| Add a chart, an engine, or a sign-in provider | [Extending Novi](../extending.md) |
