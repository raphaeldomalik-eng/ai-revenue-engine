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
  assert.deepEqual(names("https://agency.example/acts", `<h1>Our acts</h1><ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`), acts);
});

test("menus, sponsors, news cards and running text are not listed", () => {
  const list = (items: string[]) => `<ul>${items.map((item) => `<li><a href="/x">${item}</a></li>`).join("")}</ul>`;
  assert.deepEqual(names("https://agency.example/artists", `<h1>Our artists</h1><nav>${list(acts)}</nav><div class="main-menu">${list(acts)}</div><footer>${list(acts)}</footer>`), []);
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
  ]) assert.deepEqual(names("https://agency.example/artists", `<h1>Artists</h1>${body}`), []);
  assert.deepEqual(names("https://fest.example/line-up", `<h2>Line-up</h2><ul>${items("li", ["Br&ograve;n Vale (The Harbour Tour)", "Mara Vell", "Low Tide Choir", "Copper Lanterns", "Various Artists"])}</ul>`),
    ["Br\u00f2n Vale", "Mara Vell", "Low Tide Choir", "Copper Lanterns"]);
});

test("listed names are recorded for a non-venue source without asserting a relationship", () => {
  const body = page(`<h1>Roster</h1><ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`);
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
  ]) assert.deepEqual(names("https://agency.example/roster", `<h1>Our roster</h1>${body}`), [], body);
  // One contact entry among acts is dropped; the acts stay. A biography may mention a manager.
  const mixed = `<h2>Our roster</h2><ul>${[...acts, ...acts.map((act) => `${act} Two`)].map((act) => `<li><h3>${act}</h3><p>A band from the coast whose songs about tides, night ferries and a long suffering tour manager have travelled well.</p></li>`).join("")}<li><h3>Rowan Ashe</h3><p>Booking Agent</p></li></ul>`;
  const read = names("https://agency.example/roster", mixed);
  assert.equal(read.length, 8);
  assert.ok(!read.includes("Rowan Ashe"));
  // A heading inside a filter panel does not describe the list beside it.
  assert.deepEqual(names("https://agency.example/roster", `<h1>Roster</h1><div class="filters"><h4>Agents</h4></div><ul>${acts.map((act) => `<li>${act}</li>`).join("")}</ul>`), acts);
});

const people = ["Rowan Ashe", "Priya Lund", "Theo Marsh", "Nell Carden"];
const items = (words: string[], wrap: (word: string) => string = (word) => word) => `<ul>${words.map((word) => `<li>${wrap(word)}</li>`).join("")}</ul>`;

test("a repeated block with no evidence that it lists acts yields nothing", () => {
  const card = (cls: string, role: string) => people.map((person) => `<div class="${cls}"><h3>${person}</h3><p>${role}</p></div>`).join("");
  const links = (words: string[], path: (word: string) => string) => items(words, (word) => `<a href="${path(word)}">${word}</a>`);
  for (const body of [
    `<h2>Who we are</h2><div>${card("person", "Based in Leeds")}</div>`,
    `<div>${card("person", "Press Officer")}</div>`,
    `<div>${card("person", "Live &amp; A&amp;R")}</div>`,
    `<div>${card("crew", "Since 2012")}</div>`,
    `<h2>What people say</h2>${items(people, (person) => `<blockquote>Lovely to work with.</blockquote><cite>${person}</cite>`)}`,
    links(["Our Story", "Live Booking", "Gift Cards", "Join Us"], (word) => `/${word.toLowerCase().replace(" ", "-")}`),
    `<h1>Roster</h1>${links(["Folk", "Jazz", "Punk", "Soul"], (word) => `#${word.toLowerCase()}`)}`,
    `<h1>Roster</h1>${links(["Folk", "Jazz", "Punk", "Soul"], (word) => `/genre/${word.toLowerCase()}`)}`,
    items(["Day Ticket", "Weekend Ticket", "Camping Pass", "Child Entry"]),
    `<h1>Roster</h1>${links(["Tour Shirt", "Tote Bag", "Enamel Pin", "Poster Set"], (word) => `/shop/${word.toLowerCase().replace(" ", "-")}`)}`,
    items(["Apply Now", "Get Started", "Send Demo", "Join List"], (word) => `<a class="btn" href="/apply">${word}</a>`),
  ]) assert.deepEqual(names("https://agency.example/roster", body), [], body);
  // The same names are read when each links to a page of its own.
  assert.deepEqual(names("https://agency.example/roster", items(acts, (act) => `<a href="/artists/${act.length}">${act}</a>`)), acts);
  assert.deepEqual(names("https://agency.example/roster", items(acts, (act) => `<a href="https://open.spotify.com/artist/${act.length}">${act}</a>`)), acts);
});

test("builder wrappers that merely mention widget or sidebar do not hide a list", () => {
  const list = `<h2>Our artists</h2>${items(acts)}`;
  for (const cls of ["elementor-widget elementor-widget-text", "page has-sidebar", "no-sidebar content"]) {
    assert.deepEqual(names("https://agency.example/roster", `<div class="${cls}">${list}</div>`), acts, cls);
  }
  for (const attrs of ['class="sidebar"', 'class="widget recent"', 'role="complementary"']) {
    assert.deepEqual(names("https://agency.example/roster", `<div ${attrs}>${list}</div>`), [], attrs);
  }
});

test("dates are not telephone numbers, cut names are completed or dropped, and codes are decoded", () => {
  const dated = `<h2>Line-up</h2>${items(acts, (act) => `<h3>${act}</h3><p>01.02.2027 03.04.2027</p>`)}`;
  assert.deepEqual(names("https://fest.example/line-up", dated), acts);
  const cut = `<h2>Our roster</h2>${items(acts, (act) => `<a href="/artists/${act.length}" title="${act}">${act.slice(0, 6)}...</a>`)}`;
  assert.deepEqual(names("https://agency.example/roster", cut), acts);
  assert.deepEqual(names("https://agency.example/roster", `<h2>Our roster</h2>${items(acts, (act) => `${act.slice(0, 6)}&hellip;`)}`), []);
  const coded = `<h2>Our roster</h2>${items(["D&Xi;L&Xi;T&Xi;", "Br&ograve;n &amp; Co", "Mara Vell", "Low &zzzz; Tide", "Copper Lanterns"])}`;
  assert.deepEqual(names("https://agency.example/roster", coded), ["D\u039eL\u039eT\u039e", "Br\u00f2n & Co", "Mara Vell", "Copper Lanterns"]);
});

test("other people's sections and undated release cards are not read", () => {
  assert.equal(listPageKind("https://label.example/blog/catalogue"), null);
  assert.equal(listPageKind("https://service.example/for/artists"), null);
  const releases = `<h2>Releases</h2>${items(["12 March 2026", "March 2026", "4th May 2025", "June 1, 2024"])}`;
  assert.deepEqual(names("https://label.example/releases", releases), []);
});

test("very long and very large pages are read within a time bound", () => {
  const started = process.hrtime.bigint();
  for (const long of ["a".repeat(200_000), "a@".repeat(100_000), " ".repeat(200_000) + "x", "(".repeat(200_000)]) {
    names("https://agency.example/roster", `<h2>Our roster</h2>${items([long, long, long, long], (value) => `<img alt="${value}">${value}`)}`);
  }
  const many = Array.from({ length: 6_000 }, (_, i) => `<div class="row"><h4>Block ${i}</h4><ul><li><a href="/a/${i}">Act ${i} ${"x".repeat(250)}</a></li></ul></div>`).join("");
  assert.ok(many.length > 1_900_000);
  names("https://agency.example/roster", many);
  names("https://agency.example/roster", `${"<div>".repeat(250)}${items(Array.from({ length: 1_400 }, (_, i) => `Act ${i}`))}`.repeat(10));
  assert.ok(Number(process.hrtime.bigint() - started) / 1e9 < 8);
});
test("listed names never push a stored extraction past its size limit", () => {
  const long = Array.from({ length: 500 }, (_, i) => `<li><a href="/artists/${"x".repeat(600)}${i}">Invented Act ${i}</a></li>`).join("");
  const document = { url: "https://agency.example/roster", body: page(`<ul>${long}</ul>`), contentType: "text/html", kind: "HTML" } as never;
  const read = extractIndustryMentions({
    documents: [document], result: { eventCandidates: [], publicContacts: [] } as never,
    source: { subjectKey: "k", entityType: "ORGANISATION", label: "Invented Agency", sourceUrl: "https://agency.example/", locality: null },
    resultRef: "r", observedAt: "2026-12-23T00:00:00.000Z",
  });
  const listed = read.source.listed!.length;
  assert.ok(listed > 50 && listed < 500, String(listed));
  assert.ok(JSON.stringify(read).length < 190_000);
});
