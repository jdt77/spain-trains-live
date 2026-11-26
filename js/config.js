// Where the static site gets Renfe's live feeds when it is not served by server.py.
// Set to the deployed Cloudflare Worker relay (see worker/ and the README), e.g.
//   export const RELAY = "https://spain-trains-relay.<your-subdomain>.workers.dev";
// Empty string = no relay: the page then needs `python3 server.py` for live data.
export const RELAY = "https://spain-trains-relay.jdt77.workers.dev";
