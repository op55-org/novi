import { VIZ_MESSAGES } from "@novi/viz";
import type { Catalog } from "./translate.ts";

/**
 * English, the source language. Sources are English already, so only
 * messages whose wording depends on a count need an entry here: the app's,
 * and those of the words drawings write themselves (`VIZ_MESSAGES`).
 */
export const en: Catalog = {
  ...VIZ_MESSAGES,
  "{name} changed their password and kept {count} tokens": {
    one: "{name} changed their password and kept {count} token",
    other: "{name} changed their password and kept {count} tokens",
  },
  "{name} set a password with a recovery link and kept {count} tokens": {
    one: "{name} set a password with a recovery link and kept {count} token",
    other: "{name} set a password with a recovery link and kept {count} tokens",
  },
  "{name} set a new password with a reset link and kept {count} tokens": {
    one: "{name} set a new password with a reset link and kept {count} token",
    other: "{name} set a new password with a reset link and kept {count} tokens",
  },
  "{name} signed out everywhere and kept {count} tokens": {
    one: "{name} signed out everywhere and kept {count} token",
    other: "{name} signed out everywhere and kept {count} tokens",
  },
  "Download up to {count} rows, {size} ({rowSize} a row), in {time}": {
    one: "Download up to {count} row, {size} ({rowSize} a row), in {time}",
    other: "Download up to {count} rows, {size} ({rowSize} a row), in {time}",
  },
  "“{file}” has {count} rows; the answer has more.": {
    one: "“{file}” has {count} row; the answer has more.",
    other: "“{file}” has {count} rows; the answer has more.",
  },
  "Its download reached the time limit after {count} rows.": {
    one: "Its download reached the time limit after {count} row.",
    other: "Its download reached the time limit after {count} rows.",
  },
  "Its download was stopped after {count} rows.": {
    one: "Its download was stopped after {count} row.",
    other: "Its download was stopped after {count} rows.",
  },
  "Its data source stopped answering after {count} rows.": {
    one: "Its data source stopped answering after {count} row.",
    other: "Its data source stopped answering after {count} rows.",
  },
  "Its data source stopped with an error after {count} rows.": {
    one: "Its data source stopped with an error after {count} row.",
    other: "Its data source stopped with an error after {count} rows.",
  },
  "Its download failed after {count} rows.": {
    one: "Its download failed after {count} row.",
    other: "Its download failed after {count} rows.",
  },
  "{count} questions built on it will not run while it is in the trash.": {
    one: "A question built on it will not run while it is in the trash.",
    other: "{count} questions built on it will not run while it is in the trash.",
  },
  "{count} questions built on it will stop running when the dashboard is saved.": {
    one: "A question built on it will stop running when the dashboard is saved.",
    other: "{count} questions built on it will stop running when the dashboard is saved.",
  },
  "{count} cards will not be copied: you can't see them, or they are built on a question that is not copied.":
    {
      one: "{count} card will not be copied: you can't see it, or it is built on a question that is not copied.",
      other:
        "{count} cards will not be copied: you can't see them, or they are built on a question that is not copied.",
    },
  "{count} cards were not copied: you can't see them, or they are built on a question that was not copied.":
    {
      one: "{count} card was not copied: you can't see it, or it is built on a question that was not copied.",
      other:
        "{count} cards were not copied: you can't see them, or they are built on a question that was not copied.",
    },
  "Adding {count} questions. You can save when they are on the dashboard.": {
    one: "Adding the question. You can save when it is on the dashboard.",
    other: "Adding {count} questions. You can save when they are on the dashboard.",
  },
  "Connecting {count} questions to the filters. You can save when they are read.": {
    one: "Connecting a question to the filters. You can save when it is read.",
    other: "Connecting {count} questions to the filters. You can save when they are read.",
  },
  "{count} more": { one: "{count} more", other: "{count} more" },
  "Revoke your {count} tokens for agents too": {
    one: "Revoke your token for agents too",
    other: "Revoke your {count} tokens for agents too",
  },
  "There, only {groups} could see the data of {count} of its cards.": {
    one: "There, only {groups} could see the data of 1 of its cards.",
    other: "There, only {groups} could see the data of {count} of its cards.",
  },
  "{who} can open this dashboard, but only {groups} can see the data of {count} of its cards.": {
    one: "{who} can open this dashboard, but only {groups} can see the data of 1 of its cards.",
    other:
      "{who} can open this dashboard, but only {groups} can see the data of {count} of its cards.",
  },
  "{count} days": { one: "{count} day", other: "{count} days" },
  "Showing the first {count} rows": {
    one: "Showing the first row",
    other: "Showing the first {count} rows",
  },
  "The first {count} rows the database returned": {
    one: "The first row the database returned",
    other: "The first {count} rows the database returned",
  },
  "Try again in {count} minutes.": {
    one: "Try again in {count} minute.",
    other: "Try again in {count} minutes.",
  },
  "Try again in {count} seconds.": {
    one: "Try again in {count} second.",
    other: "Try again in {count} seconds.",
  },
  "{count} tables": { one: "{count} table", other: "{count} tables" },
  "{count} requests": { one: "{count} request", other: "{count} requests" },
  "{count} rows read so far": { one: "{count} row read so far", other: "{count} rows read so far" },
  "{count} fields": { one: "{count} field", other: "{count} fields" },
  "{count} tables match": { one: "{count} table matches", other: "{count} tables match" },
  "More than {count} tables match": {
    one: "More than {count} table matches",
    other: "More than {count} tables match",
  },
  "about {count} rows": { one: "about {count} row", other: "about {count} rows" },
  "All {count} rows, read {date}": {
    one: "The only row, read {date}",
    other: "All {count} rows, read {date}",
  },
  "{count} rows sampled {date}": {
    one: "{count} row sampled {date}",
    other: "{count} rows sampled {date}",
  },
  "{count} people": { one: "{count} person", other: "{count} people" },
  "{count} people cannot sign in": {
    one: "{count} person cannot sign in",
    other: "{count} people cannot sign in",
  },
  "{count} people could not sign in: {people}.": {
    one: "{count} person could not sign in: {people}.",
    other: "{count} people could not sign in: {people}.",
  },
  "{count} people signed in through it are signed out.": {
    one: "The person signed in through it is signed out.",
    other: "{count} people signed in through it are signed out.",
  },
  "{count} people signed in through it are signed out, you among them.": {
    one: "You are signed in through it, so you are signed out.",
    other: "{count} people signed in through it are signed out, you among them.",
  },
  "{count} people have no other way to sign in.": {
    one: "One person has no other way to sign in.",
    other: "{count} people have no other way to sign in.",
  },
  "{count} memberships it gave end, in {groups}.": {
    one: "The membership it gave ends, in {groups}.",
    other: "{count} memberships it gave end, in {groups}.",
  },
  "{count} attributes it gave are removed.": {
    one: "The attribute it gave is removed.",
    other: "{count} attributes it gave are removed.",
  },
  "{count} hours": { one: "{count} hour", other: "{count} hours" },
  "{count} minutes": { one: "{count} minute", other: "{count} minutes" },
  "Every {count} minutes": { one: "Every minute", other: "Every {count} minutes" },
  "Refreshing every {count} minutes": {
    one: "Refreshing every minute",
    other: "Refreshing every {count} minutes",
  },
  "About {rows} rows": { one: "About {rows} row", other: "About {rows} rows" },
  "{count} schemas": { one: "{count} schema", other: "{count} schemas" },
  "{count} chosen schemas": { one: "{count} chosen schema", other: "{count} chosen schemas" },
  "{count} tables read so far": {
    one: "{count} table read so far",
    other: "{count} tables read so far",
  },
  "{count} seconds": { one: "{count} second", other: "{count} seconds" },
  "{count} groups": { one: "{count} group", other: "{count} groups" },
  "{count} tables and schemas": {
    one: "{count} table or schema",
    other: "{count} tables and schemas",
  },
  "{count} matches": { one: "{count} match", other: "{count} matches" },
  "{count} dashboards": { one: "{count} dashboard", other: "{count} dashboards" },
  "{count} questions": { one: "{count} question", other: "{count} questions" },
  "{count} subscriptions": { one: "{count} subscription", other: "{count} subscriptions" },
  "{count} subscriptions they made": {
    one: "{count} subscription they made",
    other: "{count} subscriptions they made",
  },
  "{count} public links published as them": {
    one: "{count} public link published as them",
    other: "{count} public links published as them",
  },
  "{count} public links": { one: "{count} public link", other: "{count} public links" },
  "{count} drafts from agents": {
    one: "{count} draft from an agent",
    other: "{count} drafts from agents",
  },
  "{count} tokens for agents, limited to it": {
    one: "{count} token for an agent, limited to it",
    other: "{count} tokens for agents, limited to it",
  },
  "{count} tokens of other people, limited to their own items": {
    one: "{count} token of someone else, limited to their own items",
    other: "{count} tokens of other people, limited to their own items",
  },
  "{count} versions in its history": {
    one: "{count} version in its history",
    other: "{count} versions in its history",
  },
  "{count} kept results": { one: "{count} kept result", other: "{count} kept results" },
  "{count} questions kept only for a dashboard's history": {
    one: "{count} question kept only for a dashboard's history",
    other: "{count} questions kept only for a dashboard's history",
  },
  "The {count} questions saved on it": {
    one: "The question saved on it",
    other: "The {count} questions saved on it",
  },
  "{count} cards": { one: "{count} card", other: "{count} cards" },
  "{count} other dashboards": {
    one: "{count} other dashboard",
    other: "{count} other dashboards",
  },
  "{count} questions are built on it": {
    one: "{count} question is built on it",
    other: "{count} questions are built on it",
  },
  "{count} questions are built on what is in it": {
    one: "{count} question is built on what is in it",
    other: "{count} questions are built on what is in it",
  },
  "{count} public links to something else show it": {
    one: "{count} public link to something else shows it",
    other: "{count} public links to something else show it",
  },
  "{count} questions are built on it. Change or delete them first": {
    one: "{count} question is built on it. Change or delete it first",
    other: "{count} questions are built on it. Change or delete them first",
  },
  "{count} questions are built on what is in it. Change or delete them first": {
    one: "{count} question is built on what is in it. Change or delete it first",
    other: "{count} questions are built on what is in it. Change or delete them first",
  },
  "{count} public links to something else show it. Stop them first": {
    one: "{count} public link to something else shows it. Stop it first",
    other: "{count} public links to something else show it. Stop them first",
  },
  "Delete what is in the trash after {count} days?": {
    one: "Delete what is in the trash after a day?",
    other: "Delete what is in the trash after {count} days?",
  },
  "What is here is deleted for good after {count} days, unless something still needs it.": {
    one: "What is here is deleted for good after a day, unless something still needs it.",
    other: "What is here is deleted for good after {count} days, unless something still needs it.",
  },
  "{count} collections": { one: "{count} collection", other: "{count} collections" },
  "{count} data sources": { one: "{count} data source", other: "{count} data sources" },
  "Its {count} people leave it.": {
    one: "Its {count} person leaves it.",
    other: "Its {count} people leave it.",
  },
  "Its {count} people lose the access it gives to {what}.": {
    one: "Its {count} person loses the access it gives to {what}.",
    other: "Its {count} people lose the access it gives to {what}.",
  },
  "Add {count} people": { one: "Add {count} person", other: "Add {count} people" },
  "Added {count} people to {group}": {
    one: "Added {count} person to {group}",
    other: "Added {count} people to {group}",
  },
  "{count} changes not saved": {
    one: "{count} change not saved",
    other: "{count} changes not saved",
  },
  "The same on {count} more places.": {
    one: "The same on {count} more place.",
    other: "The same on {count} more places.",
  },
  "{count} of them cannot be saved": {
    one: "{count} cannot be saved",
    other: "{count} cannot be saved",
  },
  "Drop {count} changes": { one: "Drop {count} change", other: "Drop {count} changes" },
  "Save {count} changes?": { one: "Save {count} change?", other: "Save {count} changes?" },
  "{count} rows selected": { one: "{count} row selected", other: "{count} rows selected" },
  "Copied {count} rows": { one: "Copied {count} row", other: "Copied {count} rows" },
  "{count} values, all {value}": {
    one: "{count} value, {value}",
    other: "{count} values, all {value}",
  },
  "{count} values, {low} to {high}, last {last}": {
    one: "{count} value, {low} to {high}, last {last}",
    other: "{count} values, {low} to {high}, last {last}",
  },
};
