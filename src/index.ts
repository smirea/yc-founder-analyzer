import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { chromium, type BrowserContextOptions, type Cookie } from 'playwright-core';
import { env } from './config.ts';

const targetUrl =
	'https://www.startupschool.org/cofounder-matching/directory?q=%7B%22hasIdea%22%3A%5B%22committed%22%5D%2C%22technical%22%3A%5B%5D%2C%22timing%22%3A%5B%5D%2C%22interests%22%3A%5B%5D%2C%22responsibilities%22%3A%5B%5D%2C%22ageMin%22%3A12%2C%22ageMax%22%3A100%2C%22regions%22%3A%5B%22North+America%22%5D%7D';

const outputPath = 'data/profiles.json';
const pageSize = 20;

const directoryQuery = `
query CFM_DIRECTORY_SEARCH($input: DirectorySearchInput!) {
  cofounderMatching {
    directory {
      search(input: $input) {
        numResults
        results {
          profile {
            slug
            hasIdea
            ideas
            interests
            intro
            lastSeenAt
            equity
            freeTime
            lifeStory
            other
            reqFreeText
            responsibilities
            timing
            videoLink
            calendlyLink
            cfHasIdea
            cfHasIdeaImportance
            cfIsTechnical
            cfIsTechnicalImportance
            cfResponsibilities
            cfResponsibilitiesImportance
            cfLocation
            cfLocationImportance
            cfLocationKmRange
            cfAgeMin
            cfAgeMax
            cfAgeImportance
            cfTimingImportance
            cfInterestsImportance
            cfIsFellowAlumniImportance
            cfIsWomanImportance
            cfIsYcAlumImportance
            fymkAffinity
            fymkOverlap
            user {
              slug
              name
              firstName
              age
              avatarUrl
              impressiveThing
              education
              employment
              isTechnical
              isWoman
              location
              showYcFounder
              ycFounderLabel
              country
              region
              schools {
                name
                title
                domain
                colorPrimary
                colorSecondary
              }
            }
            company {
              name
              description
              progress
              fundingStatus
            }
          }
          highlights {
            intro
            freeTime
            lifeStory
            other
            reqFreeText
            equity
            ideas
            impressiveThing
            education
            employment
            companyName
            companyDescription
            companyProgress
            companyFunding
          }
        }
      }
    }
  }
}
`;

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

interface DirectoryResult {
	profile: Record<string, JsonValue> & {
		slug: string;
		user?: {
			name?: string;
			location?: string;
			isTechnical?: boolean;
			slug?: string;
		};
	};
	highlights?: JsonValue;
}

interface DirectorySearchResponse {
	data?: {
		cofounderMatching?: {
			directory?: {
				search?: {
					numResults?: number;
					results?: DirectoryResult[];
				};
			};
		};
	};
	errors?: Array<{ message?: string }>;
}

interface ScrapedProfile {
	id: string;
	slug: string;
	profileUrl: string;
	name: string | null;
	location: string | null;
	isTechnical: boolean | null;
	scrapedAt: string;
	profile: DirectoryResult['profile'];
	highlights?: JsonValue;
}

interface ScrapeOptions {
	maxPages: number;
	maxProfiles: number;
	debug: boolean;
}

function help() {
	console.log(`Usage:
  bun src/index.ts auth [--sync]
  bun src/index.ts scrape [--max-pages 1000] [--max-profiles 0] [--debug]

The auth command opens Chromium. Log in to YC/Startup School once; it saves the Startup School session cookie to .env.local.
The scrape command writes ${outputPath} after every profile so interrupted runs can resume without duplicates.`);
}

async function main() {
	const [command, ...args] = process.argv.slice(2);
	if (!command || command === 'help' || command === '--help' || command === '-h') {
		help();
		return;
	}

	if (command === 'auth') {
		await auth(args.includes('--sync'));
		return;
	}

	if (command === 'scrape') {
		await scrape(parseScrapeOptions(args));
		return;
	}

	throw new Error(`Unknown command: ${command}`);
}

function parseScrapeOptions(args: string[]): ScrapeOptions {
	return {
		maxPages: Number(readFlag(args, '--max-pages') ?? 1000),
		maxProfiles: Number(readFlag(args, '--max-profiles') ?? 0),
		debug: args.includes('--debug'),
	};
}

function readFlag(args: string[], name: string) {
	const index = args.indexOf(name);
	return index === -1 ? null : (args[index + 1] ?? null);
}

async function auth(sync: boolean) {
	const launchOptions = await chromeLaunchOptions();
	const browser = await chromium.launch({
		...launchOptions,
		headless: false,
	});
	const context = await browser.newContext(browserContextOptions());
	const page = await context.newPage();

	console.log('Opening YC login. Finish login in the Chromium window.');
	await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

	const deadline = Date.now() + 10 * 60 * 1000;
	while (Date.now() < deadline) {
		await page.waitForTimeout(1000);
		const url = page.url();
		if (isStartupSchoolCofounderUrl(url)) {
			await page.waitForLoadState('domcontentloaded').catch(() => {});
			const cookies = await context.cookies('https://www.startupschool.org');
			const cookieHeader = cookieHeaderForHost(cookies, 'www.startupschool.org');
			if (!cookieHeader.includes('_')) {
				throw new Error('Reached Startup School, but no usable cookies were captured.');
			}

			await saveCookieHeader(cookieHeader);
			await browser.close();

			console.log('Saved STARTUP_SCHOOL_COOKIE_HEADER to .env.local.');
			if (sync) {
				await runEnvManagerUp();
			}
			return;
		}
	}

	await browser.close();
	throw new Error('Timed out waiting for Startup School after login.');
}

async function chromeLaunchOptions(): Promise<{ executablePath: string }> {
	if (env.chromePath) {
		return { executablePath: env.chromePath };
	}

	if (existsSync('/Applications/Chromium.app/Contents/MacOS/Chromium')) {
		return { executablePath: '/Applications/Chromium.app/Contents/MacOS/Chromium' };
	}

	if (existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {
		return { executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' };
	}

	throw new Error('Could not find Chrome or Chromium. Set CHROME_PATH in .env.local and rerun auth.');
}

function browserContextOptions(): BrowserContextOptions {
	return {
		viewport: { width: 1440, height: 1000 },
		userAgent:
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
	};
}

function isStartupSchoolCofounderUrl(url: string) {
	const parsed = new URL(url);
	return parsed.hostname === 'www.startupschool.org' && parsed.pathname.startsWith('/cofounder-matching');
}

function cookieHeaderForHost(cookies: Cookie[], host: string) {
	return cookies
		.filter(cookie => {
			const domain = cookie.domain.startsWith('.') ? cookie.domain.slice(1) : cookie.domain;
			return host === domain || host.endsWith(`.${domain}`);
		})
		.map(cookie => `${cookie.name}=${cookie.value}`)
		.join('; ');
}

async function saveCookieHeader(cookieHeader: string) {
	await upsertEnvSchema('STARTUP_SCHOOL_COOKIE_HEADER', 'optional string');
	await upsertEnvLocal('STARTUP_SCHOOL_COOKIE_HEADER', cookieHeader);
}

async function upsertEnvSchema(key: string, schema: string) {
	const path = '.env';
	const current = existsSync(path) ? await readFile(path, 'utf8') : '';
	const lines = current ? current.split(/\r?\n/) : [];
	const nextLine = `${key}= # {${schema}}`;
	const index = lines.findIndex(line => line.startsWith(`${key}=`));
	if (index === -1) {
		lines.push(nextLine);
	} else {
		lines[index] = nextLine;
	}
	await writeFile(path, `${trimEmptyTail(lines).join('\n')}\n`);
}

async function upsertEnvLocal(key: string, value: string) {
	const path = '.env.local';
	const current = existsSync(path) ? await readFile(path, 'utf8') : '';
	const lines = current ? current.split(/\r?\n/) : [];
	const nextLine = `${key}=${JSON.stringify(value)}`;
	const index = lines.findIndex(line => line.startsWith(`${key}=`));
	if (index === -1) {
		lines.push(nextLine);
	} else {
		lines[index] = nextLine;
	}
	await writeFile(path, `${trimEmptyTail(lines).join('\n')}\n`);
}

function trimEmptyTail(lines: string[]) {
	const next = [...lines];
	while (next.length > 0 && next[next.length - 1] === '') {
		next.pop();
	}
	return next;
}

async function runEnvManagerUp() {
	console.log('Running env-manager up...');
	const proc = Bun.spawn(['env-manager', 'up'], {
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);

	if (stdout.trim()) {
		console.log(stdout.trim());
	}
	if (exitCode !== 0) {
		if (stderr.trim()) {
			console.error(stderr.trim());
		}
		throw new Error(`env-manager up failed with exit code ${exitCode}`);
	}
}

async function scrape(options: ScrapeOptions) {
	if (!env.startupSchoolCookieHeader) {
		throw new Error('Missing STARTUP_SCHOOL_COOKIE_HEADER. Run: bun src/index.ts auth');
	}

	const csrfToken = await fetchCsrfToken();
	const filters = targetFilters();
	const profiles = await loadProfiles();
	const byId = new Map(profiles.map(profile => [profile.id, profile]));
	let totalResults: number | null = null;
	let fetched = 0;

	for (let page = 0; page < options.maxPages; page++) {
		const input = { ...filters, page, keyword: filters.keyword ?? '' };
		const search = await fetchDirectoryPage(input, csrfToken);
		totalResults ??= search.numResults ?? 0;
		const results = search.results ?? [];
		const start = page * pageSize + 1;
		const end = page * pageSize + results.length;

		if (options.debug) {
			console.log(`page ${page + 1}: ${results.length} profiles, showing ${start}-${end} of ${totalResults}`);
		}

		if (results.length === 0) {
			break;
		}

		let newOnPage = 0;
		for (const result of results) {
			if (options.maxProfiles > 0 && fetched >= options.maxProfiles) {
				break;
			}

			const profile = normalizeProfile(result);
			const isNew = !byId.has(profile.id);
			byId.set(profile.id, profile);
			fetched++;
			if (isNew) {
				newOnPage++;
			}
			await writeProfiles([...byId.values()]);
		}

		console.log(`page ${page + 1}: saved ${newOnPage} new profiles (${byId.size} total)`);

		if (options.maxProfiles > 0 && fetched >= options.maxProfiles) {
			break;
		}
		if (totalResults !== null && end >= totalResults) {
			break;
		}
	}
}

function targetFilters() {
	const parsed = new URL(targetUrl);
	const raw = parsed.searchParams.get('q');
	if (!raw) {
		throw new Error('Target URL is missing q filters.');
	}
	return JSON.parse(raw) as Record<string, JsonValue>;
}

async function fetchCsrfToken() {
	const html = await fetchText(targetUrl);
	const token = html.match(/<meta name="csrf-token" content="([^"]+)"/)?.[1];
	if (!token) {
		if (html.includes('account.ycombinator.com') || html.includes('SignIn')) {
			throw new Error('Startup School redirected to login. Run: bun src/index.ts auth');
		}
		throw new Error('Could not find CSRF token on Startup School directory page.');
	}
	return token;
}

async function fetchText(url: string) {
	let nextUrl = url;
	for (let redirects = 0; redirects < 5; redirects++) {
		const response = await fetch(nextUrl, {
			headers: {
				accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
				cookie: env.startupSchoolCookieHeader,
				'user-agent':
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
			},
			redirect: 'manual',
		});

		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get('location');
			if (!location) {
				throw new Error(`Fetch redirected without a location header: ${nextUrl}`);
			}
			nextUrl = new URL(location, nextUrl).toString();
			if (nextUrl.includes('account.ycombinator.com')) {
				throw new Error('Startup School redirected to login. Run: bun src/index.ts auth');
			}
			continue;
		}

		if (!response.ok) {
			throw new Error(`Fetch failed ${response.status} ${response.statusText}: ${nextUrl}`);
		}
		return response.text();
	}

	throw new Error(`Too many redirects while fetching ${url}`);
}

async function fetchDirectoryPage(input: Record<string, JsonValue>, csrfToken: string) {
	const response = await fetch('https://www.startupschool.org/graphql', {
		method: 'POST',
		headers: {
			accept: '*/*',
			'content-type': 'application/json',
			cookie: env.startupSchoolCookieHeader,
			'user-agent':
				'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
			'x-csrf-token': csrfToken,
			'x-requested-with': 'XMLHttpRequest',
		},
		body: JSON.stringify({
			operationName: 'CFM_DIRECTORY_SEARCH',
			variables: { input },
			query: directoryQuery,
		}),
	});

	if (!response.ok) {
		throw new Error(`GraphQL request failed ${response.status} ${response.statusText}`);
	}

	const json = (await response.json()) as DirectorySearchResponse;
	if (json.errors?.length) {
		throw new Error(`GraphQL error: ${json.errors.map(error => error.message ?? 'unknown').join('; ')}`);
	}

	const search = json.data?.cofounderMatching?.directory?.search;
	if (!search) {
		throw new Error('GraphQL response did not include directory search data.');
	}
	return search;
}

function normalizeProfile(result: DirectoryResult): ScrapedProfile {
	return {
		id: result.profile.slug,
		slug: result.profile.slug,
		profileUrl: `https://www.startupschool.org/cofounder-matching/candidate/${result.profile.slug}?fromDirectory=true`,
		name: result.profile.user?.name ?? null,
		location: result.profile.user?.location ?? null,
		isTechnical: result.profile.user?.isTechnical ?? null,
		scrapedAt: new Date().toISOString(),
		profile: result.profile,
		...(result.highlights ? { highlights: result.highlights } : {}),
	};
}

async function loadProfiles(): Promise<ScrapedProfile[]> {
	if (!existsSync(outputPath)) {
		return [];
	}
	const parsed = JSON.parse(await readFile(outputPath, 'utf8')) as unknown;
	if (!Array.isArray(parsed)) {
		throw new Error(`${outputPath} must contain a JSON array.`);
	}
	return parsed as ScrapedProfile[];
}

async function writeProfiles(profiles: ScrapedProfile[]) {
	const sorted = [...profiles].sort((a, b) => a.slug.localeCompare(b.slug));
	const path = resolve(outputPath);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

main().catch(error => {
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
