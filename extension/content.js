// Runs on the mobile.de pages you open. Reads the listing data the page already
// embedded (no requests, no clicks) and hands it to background.js, which posts
// it to the Kurswert server. Pages without listing data are left alone.
const flight = joinFlight([...document.querySelectorAll('script:not([src])')].map((el) => el.textContent));
if (flight.includes('{"numResultsTotal"') || flight.includes('"listing":{')) {
  chrome.runtime.sendMessage({ url: location.href, flight });
}
