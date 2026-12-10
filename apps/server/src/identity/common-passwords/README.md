# Common passwords

`passwords.txt` holds the 10,000 most used passwords of 8 to 256
characters, most used first, one to a line, normalized to NFC: those Novi
would otherwise take. `index.ts` refuses a new password among them.

| | |
| --- | --- |
| Source | Mark Burnett's list of ten million passwords (xato.net), which he released into the public domain, as SecLists carries its 100,000 most used: `Passwords/Common-Credentials/xato-net-10-million-passwords-100000.txt` at commit `c205c36a445bff37f8e58a9ec829105cd4975c58` |
| Licence | SecLists' MIT licence, in `LICENSE` |
| Kept | In rank order, after NFC normalization: entries shorter than 8 characters (refused anyway), and repeats, left out; the first 10,000 that remain |

To make it again, take that file and keep, in order, each line of 8 to 256
characters once its line ending is gone and it is normalized to NFC, until
10,000 are kept.
