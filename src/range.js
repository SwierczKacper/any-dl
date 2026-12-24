import { parseTimecode, parseUnitDuration, UserFacingError } from './util.js';

/**
 * The slice of a video to fetch, from `--from`, `--to` and `--length`.
 *
 * Pure and checked before any network work, so a typo fails at once. `--length`
 * is only another way of writing `--to`: it is turned into an end here, and
 * nothing after this point knows which of the two was given. A range chosen by
 * `--chapter` needs the video's chapters and is worked out later, in
 * chapters.js; the parser has already refused it alongside these three.
 */

/**
 * Seconds from a `--length` value: a timecode as `--from` takes it ("90",
 * "1:30", "00:01:30") or a duration as `--split` takes it ("90s", "2m", "1.5h").
 */
export function parseLength(value) {
	const seconds = parseTimecode(value) ?? parseUnitDuration(value);
	if (seconds == null) {
		throw new UserFacingError(
			`--length is not a valid length: ${value}`,
			'Give a timecode such as 00:01:30 or 90, or a duration such as 90s, 15m or 1.5h.'
		);
	}
	if (!(seconds > 0)) throw new UserFacingError('--length must be longer than zero.');
	return seconds;
}

/** `{ from, to }` in seconds, either one null for "from the start" / "to the end". */
export function timeRange({ from: fromText = null, to: toText = null, length: lengthText = null } = {}) {
	const from = fromText == null ? null : parseTimecode(fromText);
	let to = toText == null ? null : parseTimecode(toText);

	if (fromText != null && from == null) throw new UserFacingError(`--from is not a valid timecode: ${fromText}`);
	if (toText != null && to == null) throw new UserFacingError(`--to is not a valid timecode: ${toText}`);
	if (lengthText != null) {
		// Also refused by the parser; repeated so this stays correct on its own.
		if (toText != null) throw new UserFacingError('--length and --to both say where to stop; use one of them.');
		to = (from ?? 0) + parseLength(lengthText);
	}
	if (from != null && to != null && to <= from) throw new UserFacingError('--to must be later than --from.');

	return { from, to };
}
