// Stand-in for Node-only packages (native canvas, vite) in the Workers bundle.
// The server only imports them on Node; importing this on Workers throws so the
// existing try/catch fallbacks kick in.
throw new Error("This package is not available on Cloudflare Workers");
export {};
