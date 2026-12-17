# Kurswert capture

Saves the mobile.de search results and listings you open in your own Chrome to the Kurswert dashboard server (http://100.75.11.36:8090, over Tailscale). It only reads the data each page already contains: no extra requests, no clicks. The nightly folds what it saved into the market data.

## INSTALL

1. Copy this `extension` folder to the work Mac (or open it from a checkout there).
2. In Chrome open `chrome://extensions` and switch on Developer mode (top right).
3. Click "Load unpacked" and choose the `extension` folder.
4. Pin "Kurswert capture" in the puzzle-piece menu so its badge shows.
5. Browse mobile.de as usual with Tailscale on: the badge counts listings saved today, `!` means the server didn't take the page (hover for why).

Pages reached by in-page navigation without a full load (some "next page" clicks) are not captured; reload the page or open listings in a new tab. After changing these files, click the reload icon on the extension's card.
