# After the first sign-in

You made the first administrator and can see the sample data. Take the rest
in this order. Everything here is under **Admin**, in the sidebar, which
only administrators see. It opens on **Data sources**.

| Step | Where | Decide |
| --- | --- | --- |
| 1. [Connect your data](data-sources.md) | **Data sources** | Which database, and who may use it at first. **Administrators only** is a safe start. |
| 2. [Tidy it](data-model.md) | **Data model** | Names people know, and which tables to hide. |
| 3. [Set the time zone and the site's name](settings.md) | **Settings** | The zone reports count days in, and the day a week starts. |
| 4. [Make groups](groups.md) | **Groups** | Teams, or roles. Access goes to groups only. |
| 5. [Say what each group may see](permissions.md) | **Permissions** | Data first, then collections. |
| 6. [Invite people](people.md), or [connect your sign-in provider](../../running.md#single-sign-on) | **People**, **Sign-in** | Links you send yourself, or accounts from your organization. |
| 7. Check one person | **Permissions**, then **One person** | That they see what you meant, table by table. |

While the sample data is all there is, **Home** offers the first step too:
**Add a data source**, or **Upload a file**.

Then remove the sample data, under **Data sources**, if you do not want
others to see it. Removing it is for good.

## What a new installation allows

- Everyone may see and edit Our analytics, so the first people in can share
  their work, and change each other's.
- Everyone may build questions on the sample data. Who may use a data source
  you add is asked when you add it.
- Agents, public links, email, street maps, and file uploads by others are
  off.

What Everyone has, every group has. Giving a new group less does nothing
until Everyone is given less: [How it adds up](permissions.md#how-it-adds-up).

If people will depend on it, also read
[Running Novi with PostgreSQL](../../running.md#with-postgresql) and
[Backups](../../running.md#backups).
