# Let an agent work as you

An agent is an assistant in a chat app or an editor, or a script. With a
token of yours it can find and read what you may see, ask questions, and
draft questions and dashboards for you to look over. It is there once an
administrator [turned agents on](../../running.md#turning-them-on).

1. Open **Account** and choose **New token**.
2. Name it after where it will be used.
3. Under **It may also**, check what it needs and no more. Reading names
   and structure is every token's.
4. Under **Advanced options**, keep it to one data source or one collection
   where that is enough.
5. Choose **Make token**, and copy it. It is shown once.
6. Give the agent the token and the **Server address** beside it
   ([for example, Claude Code](../../running.md#connecting-a-client)).

What an agent reads leaves Novi: it goes to the agent and to the model it
uses, and cannot be taken back. Keep a token as you would a password. If it
is lost, or someone else has seen it, choose **Revoke** and make another.
Revoking stops it at its next request.

Under each token, "Used … by" names the client as the client names itself.
[What else stops a token](../../running.md#when-a-token-stops).

## What it makes

Choose this before you make the token: it decides whether anyone sees the
agent's work before you do.

| With | The agent | Who sees it |
| --- | --- | --- |
| **Save drafts for me to open** | Leaves you a draft, and a link to it. The link opens it as unsaved changes. | You alone, until you save it. Not even administrators. |
| **Publish its drafts** as well | Also saves a draft as a question or dashboard, without waiting for you. It can make a new one, or [replace one](#what-it-cannot-replace). | At once: a dashboard, everyone who may see the collection; a question, those of them who may also see the data it reads. |

Where a token that can publish does so:

| Under **Advanced options**, you keep it to | It publishes in |
| --- | --- |
| No collection | **My items**, and the collections in it. |
| A collection | That one and every collection inside it, also those made later, where you may edit. In a shared one, [others see it](../share/who-sees-what.md), and those inside can be open to more people than the one you chose. |

To undo a change you did not want, go back to an
[earlier version](../share/history.md).

### What it cannot replace

An agent replaces only what you may edit, where it publishes. Even with every
ability checked, it never replaces:

- **A saved question written in SQL.** It can draft a new question instead.
- **A question that belongs to a dashboard.** That is saved with its
  dashboard, so the agent drafts the dashboard.
- **Anything changed since its draft was begun.** It has to read it again and
  make a new draft.

**Account** lists your drafts under **Drafts from agents**, the newest first,
until each is saved, discarded, or expired. Opening one leaves it there.

- A draft is removed after 30 days. Opening it gives it 30 more.
- **Discard** removes one now. Its link then opens nothing.
