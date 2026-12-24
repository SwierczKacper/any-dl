// Helper for picker.test.js: runs the CLI the way bin/any-dl.js does and
// prints the exit code it would have ended with. Run under a pty (see
// script(1)) so the VOD and clip pickers consider themselves interactive.
//
// The network is replaced before anything runs: Twitch's GraphQL endpoint
// answers with a one-entry listing of VODs and of clips, and any other request
// fails, so a test that wandered further than the picker would say so rather
// than reach a real site.
import { run } from '../src/cli.js';

const VIDEO = {
	id: '1000000001',
	title: 'A stream',
	lengthSeconds: 3600,
	publishedAt: '2026-12-01T10:00:00Z',
	viewCount: 1,
	owner: { login: 'somechannel' },
	game: { name: 'Chess' },
};
const CLIP = {
	slug: 'AClipSlug',
	title: 'A clip',
	durationSeconds: 30,
	createdAt: '2026-12-01T10:00:00Z',
	viewCount: 1,
	broadcaster: { login: 'somechannel' },
	game: { name: 'Chess' },
};

globalThis.fetch = async (url) => {
	if (String(url) !== 'https://gql.twitch.tv/gql') throw new Error(`unexpected request: ${url}`);
	const user = { videos: { edges: [{ node: VIDEO }] }, clips: { edges: [{ node: CLIP }], pageInfo: { hasNextPage: false } } };
	return new Response(JSON.stringify({ data: { user } }), { headers: { 'Content-Type': 'application/json' } });
};

let code;
try {
	code = await run(process.argv.slice(2));
} catch (error) {
	process.stdout.write(`\nERROR=${error.message}\n`);
	code = 1;
}
process.stdout.write(`\nEXIT=${code}\n`);
