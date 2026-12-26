# Invite and manage people

**Admin**, then **People**, lists everyone, with their groups and when they
last signed in.

## Invite someone

1. Choose **Invite someone**. Give a name, an email address, and groups.
2. Choose **Invite**, then **Copy link**, and send it yourself. Novi emails
   no one.

The link works once, for 7 days, and is shown only then: once you close it,
nobody can read it again. If it is lost or expired, open the person and
choose **New invitation link**, which ends the earlier one. Until they accept
it, they are **Invited**. Where single sign-on is required there is no link:
they sign in through your provider.

## Change someone

Open the person. Their name, email, groups, attributes, and whether they
are an **Administrator** are saved together with **Save changes**: all of
it, or none.

- If a save fails, your changes stay on the page.
- If someone else changed the person first, choose **Keep my changes on top
  of theirs** or **Discard my changes**.
- If you leave while it saves, what you sent may still be saved. Novi says
  on the page you went to how it ended.
- A new address ends an invitation they have not accepted: choose **New
  invitation link**. [Reports by email](../dashboards/subscriptions.md) wait
  until they sign in again with it.

| In the menu | Does |
| --- | --- |
| **What can they do?** | Shows [what they may see](permissions.md#check-one-person), table by table. |
| **Reset password** | Makes a link to choose a new password. It works once, for 24 hours. The old password works until then. |
| **Sign out everywhere** | Ends their sessions on every device. |
| **Deactivate** | Stops them signing in, ends their sessions, and revokes their invitation, reset links, and tokens for agents. Public links they published close, and their subscriptions stop. What they made stays. |
| **Reactivate** | Lets them sign in again, with the groups they had. Revoked links and tokens stay dead: they make new tokens, and someone who never accepted their invitation needs a new one. Public links they published can open again, and their subscriptions go on. |

To see someone out completely, and not only at your sign-in provider, read
[When someone leaves](../../running.md#when-someone-leaves).

Nobody can deactivate themselves. Novi always keeps one administrator who
can sign in, so the last one cannot be deactivated or taken out of
Administrators. One who has not accepted their invitation does not count.

## Remove someone for good

Deactivating someone keeps everything, so do that first. **Remove for good**
is then in their menu, and cannot be undone.

- Their name, their address, and every way they sign in are erased. What
  they made in shared collections stays.
- You choose what becomes of the items of their own: move them to a
  collection, or delete them too. Novi lists first what goes with them.
- If a sign-in provider still lets them in, take them out there first, or
  they come back as someone new.

## Attributes

An attribute is a fact about a person that decides which rows they see: a
region, a team, the accounts they look after.
[Row policies](permissions.md#limit-the-rows) read them.

- **Add an attribute**, give it a name such as `region`, and its values.
  Press Enter after each: `North`, then `East`, gives two.
- A value is kept exactly as you type it. `ACME, Inc.` is one value. Blanks
  at either end count, and are shown as `␣`.
- `42` and `0.5` are kept as numbers. `040` and `1.50` stay text, as codes
  should.
- A value you do not touch keeps its type. A `42` that was saved as text,
  say through the API, stays text until you type it again.
- With several values, **is the person's** means any of them, and **is not
  the person's** none of them:
  [Limit the rows](permissions.md#limit-the-rows).

## Given by a provider

A group or attribute marked with a provider's name was given at sign-in,
and is set again each time. Change it at the provider. One marked, for
example, **Added, and from Okta** was also added here. Removing it here
takes away only that.
