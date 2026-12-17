// Parses mobile.de pages from their RSC flight payload (extension/flight.js)
// into the classic shapes everything downstream (features, train, labels)
// expects. Used by the dashboard server for pages Lucas's browser captured and,
// run inside the page, by the scrapers.
//
// parseSrp and parseVip must stay self-contained (no references outside their
// own body): the scrapers serialize them into the page.
const { joinFlight } = require('../extension/flight');

// search results: {"numResultsTotal":N,"listings":[...],"pageNumber":P}, with
// titles and images only in the rendered card props next to each listingId
function parseSrp(s) {
  const at = s.indexOf('{"numResultsTotal"');
  if (at < 0) return null;
  let depth = 0, end = at;
  for (; end < s.length; end++) {
    if (s[end] === '{') depth++;
    else if (s[end] === '}' && --depth === 0) break;
  }
  let data;
  try { data = JSON.parse(s.slice(at, end + 1)); } catch { return null; } // payload still streaming
  if (!Array.isArray(data.listings)) return null;
  const titles = {};
  const ids = [...s.matchAll(/"listingId":(\d+)/g)];
  ids.forEach((m, i) => {
    const chunk = s.slice(m.index, ids[i + 1]?.index ?? m.index + 5000);
    const str = (key) => { const t = chunk.match(new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`)); const v = t && JSON.parse(t[1]); return v && v !== '$undefined' ? v : ''; };
    // a card repeats listingId in several props; keep the occurrence that has the title
    if (str('shortTitle')) titles[m[1]] = { ...titles[m[1]], shortTitle: str('shortTitle'), subTitle: str('subTitle') };
    // card image is a scheme-less path; the rule param picks the rendition size
    const img = chunk.match(/"src":"(img\.classistatic\.de\/[^"?]+)"/);
    if (img && !titles[m[1]]?.image) titles[m[1]] = { ...titles[m[1]], image: `https://${img[1]}?rule=mo-360w` };
  });
  const RATING = { VERY_GOOD_PRICE: 'Sehr guter Preis', GOOD_PRICE: 'Guter Preis', REASONABLE_PRICE: 'Fairer Preis', INCREASED_PRICE: 'Erhöhter Preis', HIGH_PRICE: 'Hoher Preis' };
  const items = data.listings.map((l) => {
    const t = titles[l.id] || {};
    const model = l.model?.localized || null;
    return {
      id: l.id,
      type: l.type,
      attr: l.attr,
      make: l.make?.localized || null,
      model,
      shortTitle: t.shortTitle || [l.make?.localized, model].filter(Boolean).join(' '),
      subTitle: t.subTitle || '',
      previewImage: t.image ? { src: t.image } : null,
      price: { grossAmount: l.price?.grs?.amount ?? null },
      priceRating: { rating: l.priceRating?.rating, ratingLabel: RATING[l.priceRating?.rating] || null },
      contactInfo: { country: l.attr?.cn, sellerType: l.contact?.enumType === 'DEALER' ? 'DEALER' : 'PRIVATE' },
      sellerId: l.sellerId,
    };
  });
  const PER_PAGE = 20; // regular results per page; top/eyecatcher slots are extra
  return {
    searchResults: {
      items,
      numResultsTotal: data.numResultsTotal,
      numPages: Math.min(50, Math.ceil(data.numResultsTotal / PER_PAGE)),
      page: data.pageNumber,
    },
    aggregations: null,
  };
}

// listing page: the ad is the `listing` prop that carries attributes; long
// strings (the seller description) sit in separate text rows referenced as "$<id>"
function parseVip(s) {
  const objectAt = (start) => {
    let depth = 0, inStr = false, end = start;
    for (; end < s.length; end++) {
      const ch = s[end];
      if (inStr) { if (ch === '\\') end++; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) break;
    }
    try { return JSON.parse(s.slice(start, end + 1)); } catch { return null; } // still streaming
  };
  // key order varies (new-car ads start with "isOnStock"), so try each `"listing":{`
  let ad = null;
  for (let at = s.indexOf('"listing":{'); at >= 0 && !ad; at = s.indexOf('"listing":{', at + 1)) {
    const obj = objectAt(at + '"listing":'.length);
    if (Array.isArray(obj?.attributes)) ad = obj;
  }
  if (!ad) return null;
  // text row "<id>:T<hex byte length>,<text>"; the length counts UTF-8 bytes
  const textRow = (ref) => {
    const m = typeof ref === 'string' && ref.match(/^\$([0-9a-f]+)$/);
    if (!m) return ref;
    const head = new RegExp(`(^|\\n)${m[1]}:T([0-9a-f]+),`).exec(s);
    if (!head) return null;
    const bytes = new TextEncoder().encode(s.slice(head.index + head[0].length));
    return new TextDecoder().decode(bytes.slice(0, parseInt(head[2], 16)));
  };
  ad.htmlDescription = textRow(ad.htmlDescription);
  if (ad.price?.grs && ad.price.grossAmount == null) ad.price.grossAmount = ad.price.grs.amount;
  if (ad.make?.localized) ad.make = ad.make.localized;
  if (ad.model?.localized) ad.model = ad.model.localized;
  if (ad.contact && !ad.contactInfo) ad.contactInfo = { ...ad.contact, sellerType: ad.contact.enumType === 'DEALER' ? 'DEALER' : 'PRIVATE' };
  if (ad.images && !ad.galleryImages) ad.galleryImages = ad.images.map((i) => ({ src: `https://${i.uri}?rule=mo-1024w` }));
  return { ad };
}

// drops the heaviest repeated blobs before a detail ad is stored
function slimDetail(ad) {
  const { similarAdsInfo, serviceLinks, partnerLinks, ...rest } = ad;
  return rest;
}

// in-page expressions for the scrapers (page.evaluate / waitForFunction)
const inPage = (parse) =>
  `(${parse})((${joinFlight})([...document.querySelectorAll('script:not([src])')].map((el) => el.textContent)))`;
const extractSrp = inPage(parseSrp);
const extractVip = inPage(parseVip);

module.exports = { parseSrp, parseVip, slimDetail, extractSrp, extractVip };
