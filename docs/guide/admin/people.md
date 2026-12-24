# Invite and manage people

**Admin**, then **People**, lists everyone, with their groups and when they
last signed in.

## Invite someone

1. Choose **Invite someone**. Give a name, an email address, and groups.
2. Choose **Invite**, then **Copy link**, and send it yourself. Novi emails
   no one.

The link works once, for 7 days, and is shown only then. If it is lost or
expired, open the person and choose **New invitation link**. Until they
accept it, they are **Invited**. Where single sign-on is required there is
no link: they sign in through your provider.

## Change someone

Open the person. Their name, email, groups, attributes, and whether they
are an **Administrator** are saved together with **Save changes**.

| In the menu | Does |
| --- | --- |
| **What can they do?** | Shows [what they may see](permissions.md#check-one-person), table by table. |
| **Reset password** | Makes a link to choose a new password. It works once, for 24 hours. The old password works until then. |
| **Sign out everywhere** | Ends their sessions on every device. |
| **Deactivate** | Stops them signing in and ends their sessions. What they made stays. **Reactivate** undoes it. |

There is no way to delete a person: deactivate them. Novi always keeps one
administrator who can sign in, so the last one cannot be deactivated or
taken out of Administrators.

## Attributes

An attribute is a fact about a person that decides which rows they see: a
region, a team, the accounts they look after.
[Row policies](permissions.md#limit-the-rows) read them.

- **Add an attribute**, give it a name such as `region`, and its values.
  Press Enter after each: `North`, then `East`, gives two.
- A value is kept exactly as you type it. `ACME, Inc.` is one value.
- Several values mean any of them.

## Given by a provider

A group or attribute marked with a provider's name was given at sign-in,
and is set again each time. Change it at the provider. One marked, for
example, **Added, and from Okta** was also added here. Removing it here
takes away only that.
