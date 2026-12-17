// mobile.de pages carry their data as the Next.js RSC flight payload, inlined
// as <script>self.__next_f.push([1,"..."])</script> tags. joinFlight turns the
// text of a page's inline scripts into that payload, one string. Read the tags,
// not the self.__next_f array: after hydration Next swaps push() for a callback
// and later chunks never land in the array.
//
// Shared by the extension's content script and the scraper (src/mobile_parse.js),
// so both read a page the same way.
function joinFlight(scriptTexts) {
  const PREFIX = 'self.__next_f.push(';
  return scriptTexts
    .filter((t) => t.startsWith(PREFIX))
    .map((t) => {
      try {
        const c = JSON.parse(t.slice(PREFIX.length, t.lastIndexOf(')')));
        return typeof c[1] === 'string' ? c[1] : '';
      } catch {
        return '';
      }
    })
    .join('');
}

if (typeof module !== 'undefined') module.exports = { joinFlight };
