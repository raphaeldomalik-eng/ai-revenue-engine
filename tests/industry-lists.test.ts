// Every page here is invented.
import test from "node:test";
import assert from "node:assert/strict";
import { JOB_TIME_LIMIT_MS, PAGE_TIME_LIMIT_MS, listPageKind, readListedNames, readListedNamesFromPages, withTimeLimit } from "../src/industry/lists.ts";
import { extractIndustryMentions } from "../src/industry/extract.ts";

const page = (body: string) => `<html><head><title>Invented Agency</title></head><body>${body}</body></html>`;
const names = (url: string, body: string) => readListedNames({ url, body: page(body) }).map((item) => item.name);
const roster = (body: string) => names("https://agency.example/roster", body);
const acts = ["Copper Lanterns", "The Paper Kites Club", "Mara Vell", "Low Tide Choir"];
const people = ["Rowan Ashe", "Priya Lund", "Theo Marsh", "Nell Carden"];
const own = (name: string) => `/artists/${encodeURIComponent(name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40))}`;
/** A list whose entries each link to their own page unless `inner` says otherwise. */
const items = (words: string[], inner: (word: string) => string = (word) => `<a href="${own(word)}">${word}</a>`) =>
  `<ul>${words.map((word) => `<li>${inner(word)}</li>`).join("")}</ul>`;
const linked = (word: string, extra = "") => `<h3>${word}</h3><a href="${own(word)}">More</a>${extra}`;
const extract = (url: string, body: string, entityType = "ORGANISATION") => extractIndustryMentions({
  documents: [{ url, body: page(body), contentType: "text/html", kind: "HTML" } as never], result: { eventCandidates: [], publicContacts: [] } as never,
  source: { subjectKey: "k", entityType, label: "Invented Agency", sourceUrl: "https://agency.example/", locality: null },
  resultRef: "r", observedAt: "2026-12-23T00:00:00.000Z",
});

test("only a list address is read, and a single item's page is not", () => {
  assert.equal(listPageKind("https://agency.example/our-artists/"), "roster");
  assert.equal(listPageKind("https://fest.example/line-up/saturday"), "lineup");
  assert.equal(listPageKind("https://label.example/releases"), "releases");
  for (const url of ["https://agency.example/artists/mara-vell", "https://agency.example/about", "https://label.example/blog/catalogue",
    "https://service.example/for/artists", "https://agency.example/latest/artists", "https://agency.example/people/talent"]) assert.equal(listPageKind(url), null, url);
});

test("entries that link to their own page are read, on an address or one heading that names the list", () => {
  const cards = acts.map((act, i) => `<div class="card card-${i}"><a href="/artists/${i}"><img alt="${act} photo"></a><h3>${act}</h3><a href="/artists/${i}">Read more</a></div>`).join("");
  const found = readListedNames({ url: "https://agency.example/roster/", body: page(`<main><div class="grid">${cards}</div></main>`) });
  assert.deepEqual(found.map((item) => item.name), acts);
  assert.equal(found[0]!.url, "https://agency.example/artists/0");
  assert.equal(found[0]!.kind, "roster");
  assert.deepEqual(names("https://agency.example/who", `<header><h1>Our artists</h1></header>${items(acts)}`), acts);
  assert.deepEqual(names("https://agency.example/who", `<h1>Artists announced for summer</h1>${items(acts)}`), []);
  // A link straight under the site root proves a page of its own only in a long list.
  const long = Array.from({ length: 12 }, (_, i) => `Invented Act ${i}`);
  assert.deepEqual(roster(items(long, (word) => `<a href="/${word.toLowerCase().replace(/ /g, "-")}">${word}</a>`)), long);
});

test("without an own page on the same site nothing is read, even directly under the list heading", () => {
  for (const body of [
    `<h1>Roster</h1>${items(acts, (word) => word)}`,
    `<h1>Roster</h1>${items(acts, (word) => `<a href="https://open.spotify.com/artist/${word.length}">${word}</a>`)}`,
    `<h1>Roster</h1>${items(acts, (word) => `<a href="#${word.length}">${word}</a>`)}`,
    items(["Folk", "Jazz", "Punk", "Soul"], (word) => `<a href="/genre/${word.toLowerCase()}">${word}</a>`),
    items(["Tour Shirt", "Tote Bag", "Enamel Pin", "Poster Set"], (word) => `<a href="/shop/${word.toLowerCase().replace(" ", "-")}">${word}</a>`),
    items(people, (word) => `<a href="/people/${word.toLowerCase().replace(" ", "-")}">${word}</a>`),
    items(acts, (word) => `<a href="/latest/${word.length}">${word}</a>`),
    items(acts, (word) => `<a href="/news/${word.length}">${word}</a>`),
    items(["Our Story", "Live Booking", "Gift Cards", "Join Us"], (word) => `<a href="/${word.toLowerCase().replace(" ", "-")}">${word}</a>`),
  ]) assert.deepEqual(roster(body), [], body);
});

test("menus, controls, side panels and sponsors are not lists; builder wrappers are not side panels", () => {
  for (const body of [
    `<nav>${items(acts)}</nav><div class="main-menu">${items(acts)}</div><footer>${items(acts)}</footer>`,
    `<h2>Our sponsors</h2>${items(acts)}`,
    `<div class="a11y-toolbar">${items(acts)}</div>`,
    `<div class="sidebar">${items(acts)}</div>`,
    `<div class="widget recent">${items(acts)}</div>`,
    `<div role="complementary">${items(acts)}</div>`,
  ]) assert.deepEqual(roster(body), [], body);
  for (const cls of ["elementor-widget elementor-widget-text", "page has-sidebar", "no-sidebar content"]) assert.deepEqual(roster(`<div class="${cls}">${items(acts)}</div>`), acts, cls);
  // A heading inside a filter panel does not describe the list beside it.
  assert.deepEqual(roster(`<div class="filters"><h4>Agents</h4></div>${items(acts)}`), acts);
});

test("people with a job title, e-mail, telephone or under a people heading are never entries", () => {
  for (const extra of ["<p>Booking Agent</p>", `<a href="mailto:p@agency.example">Email</a>`, "<p>0117 496 0000</p>"]) assert.deepEqual(roster(items(people, (word) => linked(word, extra))), [], extra);
  for (const heading of ["Agents", "Our Team", "Meet the team", "Contacts"]) assert.deepEqual(roster(`<h2>${heading}</h2>${items(people)}`), [], heading);
  const eight = [...acts, ...acts.map((act) => `${act} Two`)];
  const bio = "<p>A band from the coast whose songs about tides, night ferries and a long suffering tour manager have travelled well.</p>";
  const read = roster(`<ul>${eight.map((act) => `<li>${linked(act, bio)}</li>`).join("")}<li>${linked("Rowan Ashe", "<p>Booking Agent</p>")}</li></ul>`);
  assert.deepEqual(read, eight);
});

test("times, days and stage headings are never entries, and dates are not telephone numbers", () => {
  const url = "https://fest.example/line-up";
  for (const words of [["12:00", "1pm", "14.30 - 15.00", "9:15 pm"], ["Monday", "Tuesday", "Friday", "Saturday"]]) assert.deepEqual(names(url, items(words)), []);
  const stages = ["Main Stage", "Second Stage", "Wood Arena", "River Tent"].map((stage) => `<div class="block"><h3>${stage}</h3>${items(acts.slice(0, 2))}</div>`).join("");
  assert.ok(!names(url, stages).some((name) => /Stage|Arena|Tent/.test(name)));
  assert.deepEqual(names(url, items(acts, (word) => linked(word, "<p>01.02.2027 03.04.2027</p>"))), acts);
});

test("cut names are completed or dropped, codes are decoded and unstorable characters removed", () => {
  assert.deepEqual(roster(items(acts, (act) => `<a href="${own(act)}" title="${act}">${act.slice(0, 6)}...</a>`)), acts);
  assert.deepEqual(roster(items(acts, (act) => `<a href="${own(act)}">${act.slice(0, 6)}&hellip;</a>`)), []);
  const coded = ["D&Xi;L&Xi;T&Xi;", "Br&ograve;n &amp; Co", "Mara\u0000 Vell\ud800", "Low &zzzz; Tide", "Copper Lanterns"];
  assert.deepEqual(roster(items(coded, (word) => `<a href="/artists/${coded.indexOf(word)}">${word}</a>`)), ["D\u039eL\u039eT\u039e", "Br\u00f2n & Co", "Mara Vell", "Copper Lanterns"]);
});

test("listed names are recorded for a non-venue source without asserting a relationship", () => {
  for (const type of ["ORGANISATION", "CREATIVE_ENTITY"]) {
    const read = extract("https://agency.example/roster", items(acts), type);
    assert.deepEqual(read.source.listed?.map((item) => item.name), acts);
    assert.equal(read.source.listedDropped, undefined);
    assert.deepEqual(read.mentions, []);
  }
  assert.equal(extract("https://agency.example/roster", items(acts), "VENUE").source.listed, undefined);
});

test("listed names never push a stored record past its size limit, and the names left out are counted", () => {
  const long = Array.from({ length: 500 }, (_, i) => `<li><a href="/artists/${"x".repeat(600)}${i}">Invented Act ${i}</a></li>`).join("");
  const read = extract("https://agency.example/roster", `<ul>${long}</ul>`);
  const listed = read.source.listed!.length;
  assert.ok(listed > 50 && listed < 500, String(listed));
  assert.equal(listed + read.source.listedDropped!, 500);
  assert.ok(JSON.stringify(read).length < 190_000);
});

test("hostile and very large pages are read within a time bound", () => {
  const started = process.hrtime.bigint();
  const long = [`<img alt="${"a".repeat(200_000)}">`, "a@".repeat(100_000), `${" ".repeat(200_000)}x`, "(".repeat(200_000)];
  for (const value of long) roster(items(["a", "b", "c", "d"], () => value));
  // A very long ancestor class with many headings below it.
  roster(`<div class="${"ab-".repeat(64_000)}">${Array.from({ length: 3_000 }, (_, i) => `<h2>H${i}</h2><p>x</p>`).join("")}</div>`);
  roster(`${"<h1>".repeat(256)}${"word ".repeat(400_000)}`);
  const many = Array.from({ length: 6_000 }, (_, i) => `<div class="row"><h4>Block ${i}</h4>${items([`Act ${i} ${"x".repeat(250)}`])}</div>`).join("");
  assert.ok(many.length > 1_900_000);
  roster(many);
  assert.ok(Number(process.hrtime.bigint() - started) / 1e9 < 10);
});

test("the hard time limit stops a pattern part way through and returns nothing", () => {
  const started = Date.now();
  assert.equal(withTimeLimit(() => String(/^(a+)+$/.test(`${"a".repeat(40)}!`)), "stopped", 200), "stopped");
  assert.ok(Date.now() - started < 5_000);
  assert.equal(withTimeLimit(() => "done", "stopped", 200), "done");
});

test("a class on the page body does not switch off the staff and sponsor checks", () => {
  for (const cls of ["has-menu", "filters-enabled", "facet page"]) {
    for (const heading of ["Our Team", "Our sponsors"]) {
      const html = `<html class="${cls}"><body class="${cls}"><h2>${heading}</h2>${items(people)}</body></html>`;
      assert.deepEqual(readListedNames({ url: "https://agency.example/roster", body: html }), [], `${cls} ${heading}`);
    }
  }
});

test("the pages of one job share one time limit, and pages after it give no list", () => {
  let clock = 0;
  const limits: number[] = [];
  const slow = (input: { url: string }, limitMs = PAGE_TIME_LIMIT_MS) => {
    limits.push(limitMs);
    clock += limitMs;
    return [{ kind: "roster" as const, name: input.url, url: null, sourceUrl: input.url }];
  };
  const found = readListedNamesFromPages(Array.from({ length: 30 }, (_, i) => ({ url: `https://agency.example/roster?${i}`, body: "" })), () => clock, slow);
  assert.equal(clock, JOB_TIME_LIMIT_MS);
  assert.deepEqual(limits, [1_500, 1_500, 1_500, 500]);
  assert.equal(found.length, 4);
});

test("heavily indented markup and long picture labels give whole names, not cut ones", () => {
  const gap = `\n${" ".repeat(400)}`;
  const indented = acts.map((act) => `<li>${gap}<div>${gap}<a href="${own(act)}">${gap}<span>${gap}${act.split(" ").join(`</span>${gap}<span>${gap}`)}</span></a>${gap}</div></li>`).join(gap);
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${indented}</ul>`), acts);
  const pictured = acts.map((act) => `<li><a href="${own(act)}"><img alt="${gap}${act.split(" ").join(gap)}${gap}photo"></a></li>`).join("");
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${pictured}</ul>`), acts);
});

// Invented roster where the pictures carry file names, as uploaded pictures often do.
test("a picture file name is never a name, and a picture label counts only when the entry's own address agrees", () => {
  const labels = ["IMG_4021.jpg", "Untitled design (3)", "DSC01234", "WhatsApp Image 2024-03-01", "Screenshot 12", "band-photo-final.png", "Press shot"];
  const pictures = labels.map((label, i) => `<li><a href="/artists/act-${i}"><img alt="${label}"></a></li>`).join("");
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${pictures}</ul>`), []);
  const named = acts.map((act, i) => `<li><a href="/artists/act-${i}"><img alt="IMG_40${i}.jpg"></a><a href="/artists/act-${i}">${act}</a></li>`).join("");
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${named}</ul>`), acts);
  const logos = acts.map((act) => `<li><a href="${own(act)}"><img alt="${act} logo"></a></li>`).join("");
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${logos}</ul>`), acts);
});

// Release, shop, news and event blocks on a page that lists artists. Every name is invented.
const titles = ["Harbour Lights EP", "Slow Weather", "Paper Moons", "North of Nowhere"];
const block = (heading: string, words: string[], link: (word: string) => string) =>
  `<section><h2>${heading}</h2><ul>${words.map((word) => `<li><h3>${word}</h3><a href="${link(word)}">${word}</a></li>`).join("")}</ul></section>`;
const at = (folder: string) => (word: string) => `/${folder}/${word.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

test("release, shop, news and event entries are never acts, by their section or their link", () => {
  for (const [heading, folder] of [["Latest releases", "releases"], ["Latest releases", "music"], ["Out now", "artists"], ["Shop", "shop"], ["News", "news"], ["Upcoming events", "events"], ["Selected work", "releases"]] as const) {
    assert.deepEqual(names("https://label.example/artists", block(heading, titles, at(folder))), [], `${heading} /${folder}/`);
    assert.deepEqual(names("https://label.example/artists", block("Artists", acts, at("artists")) + block(heading, titles, at(folder))), acts, `${heading} beside the roster`);
  }
});

test("a booking or label page takes no release block as its roster", () => {
  const out = (word: string) => `https://links.example/${word.toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
  const body = `<p>Invented Records is an independent record label.</p>${block("Artists", acts, at("artists"))}${block("Latest releases", titles, out)}`;
  const found = extract("https://agency.example/artists", body).mentions.map((mention) => JSON.stringify(mention)).join(" ");
  assert.ok(acts.every((act) => found.includes(act)), found);
  assert.ok(!titles.some((title) => found.includes(title)), found);
});

test("format headings and record links are not acts, and a heading that only starts like events is a roster", () => {
  for (const heading of ["Singles", "Albums", "Vinyl", "New Music", "Now Available", "Our Records"]) {
    assert.deepEqual(names("https://label.example/artists", block(heading, titles, at("music"))), [], heading);
  }
  for (const folder of ["album", "track", "releases-archive"]) {
    const cards = `<ul>${titles.map((title) => `<li><a href="/${folder}/${at("x")(title).slice(3)}">${title}</a></li>`).join("")}</ul>`;
    assert.deepEqual(names("https://label.example/artists", cards), [], folder);
  }
  for (const heading of ["Events Bands", "Gigs and Events Acts", "Shows Bands"]) {
    assert.deepEqual(names("https://agency.example/artists", block(heading, acts, at("artists"))), acts, heading);
  }
});

test("a release block under a third-level heading is not taken as a roster", () => {
  const out = (word: string) => `https://links.example/${word.toLowerCase().replace(/[^a-z0-9]+/g, "")}`;
  for (const [level, heading] of [[3, "Releases"], [3, "Latest releases"], [2, "Singles"], [3, "Albums"]] as const) {
    const links = titles.map((title) => `<li><a href="${out(title)}">${title}</a></li>`).join("");
    const cards = titles.map((title) => `<h3>${title}</h3><a href="${out(title)}">${title}</a>`).join("");
    for (const inner of [`<h${level}>${heading}</h${level}><ul>${links}</ul>`, `<h2>${heading}</h2>${cards}`]) {
      const body = `<p>Invented Records is an independent record label.</p>${block("Artists", acts, at("artists"))}${inner}`;
      const found = extract("https://agency.example/artists", body).mentions.map((mention) => JSON.stringify(mention)).join(" ");
      assert.ok(acts.every((act) => found.includes(act)), `${heading}: ${found}`);
      assert.ok(!titles.some((title) => found.includes(title)), `${heading}: ${found}`);
    }
  }
});

test("file names are never acts in headings or link text, and a picture label agrees with a .html address", () => {
  const files = ["_MG_8812", "final_v2", "banner-home", "3f9a1c07be42d9aa", "Press Shot 2024"];
  const items = (tag: string) => files.map((file, i) => `<li><${tag}><a href="/artists/act-${i}">${file}</a></${tag}></li>`).join("");
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${items("h3")}</ul>`), []);
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${items("span")}</ul>`), []);
  const pictures = acts.map((act) => `<li><a href="/artists/${act.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.html"><img alt="${act}"></a></li>`).join("");
  assert.deepEqual(roster(`<h1>Roster</h1><ul>${pictures}</ul>`), acts);
});
