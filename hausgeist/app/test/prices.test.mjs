import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRobots, robotsAllows, extractOffer } from "../dist/core/price-service.js";

test("robots.txt: eigene Gruppe, Platzhalter, Allow schlägt kürzeres Disallow", () => {
  const r = parseRobots(`User-agent: *\nDisallow: /search\nDisallow: /*?sort=\nAllow: /search/help\n\nUser-agent: GPTBot\nDisallow: /`);
  assert.equal(robotsAllows(r, "/product/123"), true);
  assert.equal(robotsAllows(r, "/search?q=x"), false);
  assert.equal(robotsAllows(r, "/search/help"), true);
  assert.equal(robotsAllows(r, "/kategorie?sort=preis"), false);
  const mine = parseRobots(`User-agent: *\nAllow: /\n\nUser-agent: HausgeistPreis\nDisallow: /p/`);
  assert.equal(robotsAllows(mine, "/p/1"), false);
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow: /$"), "/produkt"), true);
});

test("Produktdaten aus JSON-LD", () => {
  const html = `<html><head><title>X</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Dyson V15 Detect","gtin13":"5025155071735",
    "offers":{"@type":"Offer","price":"549.00","priceCurrency":"EUR","availability":"https://schema.org/InStock",
    "shippingDetails":{"@type":"OfferShippingDetails","shippingRate":{"@type":"MonetaryAmount","value":"4.99","currency":"EUR"}}}}</script></head></html>`;
  const o = extractOffer(html, "https://shop.example/p/1");
  assert.equal(o.price_cents, 54900);
  assert.equal(o.shipping_cents, 499);
  assert.equal(o.available, true);
  assert.equal(o.gtin, "5025155071735");
  assert.equal(o.name, "Dyson V15 Detect");
});

test("Rückfall auf Meta-Tags und deutsche Zahlen", () => {
  const html = `<meta property="product:price:amount" content="1.299,95"><meta property="product:availability" content="out of stock"><title>TV</title>`;
  const o = extractOffer(html, "https://x");
  assert.equal(o.price_cents, 129995);
  assert.equal(o.available, false);
});
