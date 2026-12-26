# Who sees what

To see an answer, someone signed in needs both of these. Neither gives the
other.

| They need | It decides | An administrator gives it in |
| --- | --- | --- |
| To open its collection | Whether they can find what is in it, and open a dashboard | [Permissions, on collections](../admin/permissions.md#collections) |
| To see the data it reads | Whether a question is listed there, opens, and answers, and with which rows | [Permissions, on data](../admin/permissions.md#data) |

**A dashboard and a question differ.** Whoever may open its collection opens
a dashboard: a card on data they may not see says so, and the others answer.
A question they may not see the data of is not listed for them at all, and
its link opens nothing.

A question runs as the person looking at it. So two people can see
different numbers on one dashboard, and both be right: each sees the
[rows they may](../admin/permissions.md#limit-the-rows). Administrators
can open everything and see all rows.

## Where you save it

| Kept in | Who can open it |
| --- | --- |
| **My items** | You and administrators. Novi says **Only you**, which leaves administrators out. |
| A shared collection | The groups that may see it. Its page names them. For a question, those of them who may see its data. |
| A draft an [agent](../account/agents.md) saved for you | You alone, until you save it or the agent publishes it. |

## How it reaches them

| They get | Whose access counts | So they see |
| --- | --- | --- |
| The link from **Copy link** | Their own, after signing in | Nothing, unless they may open the collection. Then the rows they may see. |
| An [email on a schedule](../dashboards/subscriptions.md) | Each recipient's, who has an account | Their own rows. Someone who may see none of it gets no email. |
| A [public link](../../running.md#public-links) | The administrator's who published it | What that administrator sees, of the columns they approved. They need no account, and no limit on rows holds for them. |
| A [downloaded file](../questions/download.md), a picture, or an email passed on | Nobody's any more | Everything in it. |
| An answer from an agent | That of the person whose token it is, less what the token leaves out | What that person may see. It then goes to the model the agent uses. |

**A filter is not a limit.** Whoever can open a dashboard can change its
filters, on a public link too. To keep rows from someone, limit the rows of
their group.

**A public link shows every visitor the same.** Someone who may see only
their own region or customers needs an account.

## What changes it later

- **Someone's groups change, or what a group may see.** It holds from the next
  question they ask or open.
- **A question moves.** It takes the access of the collection it moves to.
- **Access to a table is lowered.** Saved SQL can still read the table, until
  the group [cannot see anything](../admin/permissions.md#sql) of it.
- **A file is replaced or added to.** Everyone who can see the table sees
  the new rows, and a public link that shows it can too.
  [Check who, first](../questions/upload-a-file.md#change-it-later).
- **An agent publishes.** A token with **Publish its drafts** can save where
  others see it without asking you, in the collection it is kept to and in
  every one inside that.
  [What a token can publish](../account/agents.md#what-it-makes).

An administrator can look up what any person may see:
[Check one person](../admin/permissions.md#check-one-person).
