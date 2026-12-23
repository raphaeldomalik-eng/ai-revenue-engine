// Every page here is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { listPageKind, readListedNames } from "../src/industry/lists.ts";
import { extractIndustryMentions } from "../src/industry/extract.ts";

const page = (body: string) => `<html><head><title>Invented Agency</title></head><body>${body}</body></html>`;
const names = (url: string, body: string) => readListedNames({ url, body: page(body) }).map((item) => item.name);
const acts = ["Copper Lanterns", "The Paper Kites Club", "Mara Vell", "Low Tide Choir"];

test("only a list address is read, and a single item's page is not", () => {
  assert.equal(listPageKind("https://agency.example/our-artists/"), "roster");
  assert.equal(listPageKind("https://fest.example/line-up/saturday"), "lineup");
  assert.equal(listPageKind("https://label.example/releases"), "releases");
  assert.equal(listPageKind("https://agency.example/artists/mara-vell"), null);
  assert.equal(listPageKind("https://agency.example/about"), null);
});

test("cards, list items and headed blocks give one name each with their link", () => {
  const cards = acts.map((act, i) => `<div class="card card-${i}"><a href="/artists/${i}"><img alt="${act} photo"></a><h3>${act}</h3><a href="/artists/${i}">Read more</a></div>`).join("");
  const found = readListedNames({ url: "https://agency.example/roster/", body: page(`<main><div class="grid">${cards}</div></main>`) });
  assert.deepEqual(found.map((item) => item.name), acts);
  assert.equal(found[0]!.url, "https://agency.example/artists/0");
  assert.equal(found[0]!.kind, "roster");
  assert.deepEqual(names("https://agency.example/acts", `<ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`), acts);
});

test("menus, sponsors, news cards and running text are not listed", () => {
  const list = (items: string[]) => `<ul>${items.map((item) => `<li><a href="/x">${item}</a></li>`).join("")}</ul>`;
  assert.deepEqual(names("https://agency.example/artists", `<nav>${list(acts)}</nav><div class="main-menu">${list(acts)}</div><footer>${list(acts)}</footer>`), []);
  assert.deepEqual(names("https://fest.example/line-up", `<h2>Our sponsors</h2>${list(acts)}`), []);
  assert.deepEqual(names("https://agency.example/artists", `<ul>${acts.map((act) => `<li><a href="/news/x">${act} announced</a></li>`).join("")}</ul>`), []);
  assert.deepEqual(names("https://agency.example/artists", "<p>We work with many acts.</p><p>Come and say hello.</p><p>Since 2001.</p><p>Based here.</p>"), []);
  assert.deepEqual(names("https://agency.example/artists", list(["One", "Two", "Three"])), []);
});

test("controls, icon sprites and cookie or accessibility panels are not lists; names are tidied", () => {
  const items = (tag: string, words: string[]) => words.map((word) => `<${tag}>${word}</${tag}>`).join("");
  const genres = ["Folk", "Jazz", "Punk", "Soul"];
  for (const body of [
    `<div class="button-group">${items("label", genres)}</div>`,
    `<svg>${items("symbol", genres)}</svg>`,
    `<div class="a11y-toolbar"><ul>${items("li", genres)}</ul></div>`,
    `<table><tbody>${genres.map((word) => `<tr class="cookielawinfo-row"><td>${word}</td></tr>`).join("")}</tbody></table>`,
  ]) assert.deepEqual(names("https://agency.example/artists", body), []);
  assert.deepEqual(names("https://fest.example/line-up", `<ul>${items("li", ["Br&ograve;n Vale (The Harbour Tour)", "Mara Vell", "Low Tide Choir", "Copper Lanterns", "Various Artists"])}</ul>`),
    ["Br\u00f2n Vale", "Mara Vell", "Low Tide Choir", "Copper Lanterns"]);
});

test("listed names are recorded for a non-venue source without asserting a relationship", () => {
  const body = page(`<ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`);
  const document = { url: "https://agency.example/roster", body, contentType: "text/html", kind: "HTML" } as never;
  const read = (entityType: string) => extractIndustryMentions({
    documents: [document], result: { eventCandidates: [], publicContacts: [] } as never,
    source: { subjectKey: "k", entityType, label: "Invented Agency", sourceUrl: "https://agency.example/", locality: null },
    resultRef: "r", observedAt: "2026-12-23T00:00:00.000Z",
  });
  for (const type of ["ORGANISATION", "CREATIVE_ENTITY"]) {
    assert.deepEqual(read(type).source.listed?.map((item) => item.name), acts);
    assert.deepEqual(read(type).mentions, []);
  }
  assert.equal(read("VENUE").source.listed, undefined);
});

test("staff and contact blocks are skipped, and one exact heading may name the list", () => {
  const list = `<ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`;
  assert.deepEqual(names("https://agency.example/roster", `<div id="agentlist">${list}</div>`), []);
  assert.deepEqual(names("https://agency.example/roster", `<h3>Contact</h3>${list}`), []);
  assert.deepEqual(names("https://agency.example/who", `<h1>Our artists</h1>${list}`), acts);
  const tagged = acts.map((act, i) => `<div class="act agent-${i} tag${act.length}x folk-${i}"><h3>${act}</h3></div>`).join("");
  assert.deepEqual(names("https://agency.example/roster", `<h2>Our roster</h2><div class="grid">${tagged}</div>`), acts);
  assert.deepEqual(names("https://agency.example/who", `<h1>Artists announced for summer</h1>${list}`), []);
});

test("people with a job title, e-mail, telephone or under a people heading are never roster entries", () => {
  const people = ["Rowan Ashe", "Priya Lund", "Theo Marsh", "Nell Carden"];
  const cards = (extra: (person: string, i: number) => string) => people.map((person, i) => `<li><h3>${person}</h3>${extra(person, i)}</li>`).join("");
  for (const body of [
    `<ul>${cards(() => "<p>Booking Agent</p>")}</ul>`,
    `<ul>${cards((_, i) => `<a href="mailto:p${i}@agency.example">Email</a>`)}</ul>`,
    `<ul>${cards((_, i) => `<p>0117 496 000${i}</p>`)}</ul>`,
    ...["Agents", "Our Team", "Meet the team", "Contacts"].map((heading) => `<h2>${heading}</h2><ul>${cards(() => "")}</ul>`),
  ]) assert.deepEqual(names("https://agency.example/roster", body), [], body);
  // One contact entry among acts is dropped; the acts stay. A biography may mention a manager.
  const mixed = `<ul>${[...acts, ...acts.map((act) => `${act} Two`)].map((act) => `<li><h3>${act}</h3><p>A band from the coast whose songs about tides, night ferries and a long suffering tour manager have travelled well.</p></li>`).join("")}<li><h3>Rowan Ashe</h3><p>Booking Agent</p></li></ul>`;
  const read = names("https://agency.example/roster", mixed);
  assert.equal(read.length, 8);
  assert.ok(!read.includes("Rowan Ashe"));
  // A heading inside a filter panel does not describe the list beside it.
  assert.deepEqual(names("https://agency.example/roster", `<div class="filters"><h4>Agents</h4></div><ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`), acts);
});
