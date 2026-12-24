import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFromFetchedDocuments } from "../src/nexus/source-discovery/crawler.ts";

// Invented pages.
const contactsOf = (body: string) => extractFromFetchedDocuments(
  [{ url: "https://lantern.co.uk/contact", body: `<html><body>${body}</body></html>`, contentType: "text/html" } as never], ["PUBLIC_CONTACT"], "",
).publicContacts.map((contact) => `${contact.type}:${contact.value}`);

test("stray punctuation after a mailto address does not lose it", () => {
  for (const tail of ["/", ".", "./", ",", ";", ":", "%3E"]) {
    assert.deepEqual(contactsOf(`<p><a href="mailto:hello@lantern.co.uk${tail}">Write to us</a></p>`), ["EMAIL:hello@lantern.co.uk"], tail);
    assert.deepEqual(contactsOf(`<p><a href="mailto:hello@lantern.co.uk${tail}">hello@lantern.co.uk</a></p>`), ["EMAIL:hello@lantern.co.uk"], tail);
  }
  assert.deepEqual(contactsOf(`<p><a href="mailto:other@lantern.co.uk">hello@lantern.co.uk</a></p>`).filter((c) => c.includes("other@")), []);
});

test("characters that can belong to an address are kept", () => {
  for (const address of ["first.hire+x@lantern.co.uk", "a_b-c@lantern.co.uk"]) {
    assert.deepEqual(contactsOf(`<p><a href="mailto:${address}">Write to us</a></p>`), [`EMAIL:${address}`], address);
  }
});
