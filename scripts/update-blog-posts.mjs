#!/usr/bin/env node
/**
 * Sync latest blog articles from RSS 2.0 into README.md between
 * <!-- BLOG-POST-LIST:START --> and <!-- BLOG-POST-LIST:END -->.
 *
 * Zero external dependencies; requires Node.js 22+.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const START_MARKER = '<!-- BLOG-POST-LIST:START -->';
const END_MARKER = '<!-- BLOG-POST-LIST:END -->';
const DEFAULT_FEEDS = [
  'https://blog.365hbgj.com/rss.xml',
  'https://eurus061.github.io/rss.xml',
];
const USER_AGENT = 'Eurus061-Profile-Updater/1.0 (+https://github.com/Eurus061/Eurus061)';

function parseArgs(argv) {
  const options = {
    readme: 'README.md',
    feedFile: null,
    max: 5,
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--readme') {
      options.readme = requireArgValue(argv, ++i, '--readme');
    } else if (arg === '--feed-file') {
      options.feedFile = requireArgValue(argv, ++i, '--feed-file');
    } else if (arg === '--max') {
      const raw = requireArgValue(argv, ++i, '--max');
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
        throw new Error(`Invalid --max value "${raw}". Expected an integer between 1 and 20.`);
      }
      options.max = parsed;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

function requireArgValue(argv, index, flag) {
  const value = argv[index];
  if (!value || value.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/update-blog-posts.mjs [options]',
      '',
      'Options:',
      '  --readme <path>     Path to target Markdown file (default: README.md)',
      '  --feed-file <path>  Read RSS XML from a local file instead of fetching URLs',
      '  --max <n>           Maximum number of posts to keep (default: 5)',
      '  --dry-run           Print rendered block without writing README.md',
      '  -h, --help          Show this help message',
    ].join('\n'),
  );
}

function stripCdata(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
}

function decodeEntities(value) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'",
    nbsp: ' ',
  };

  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower in named) return named[lower];
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return full;
  });
}

function extractTag(block, tagName) {
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const match = block.match(regex);
  if (!match) return '';
  return decodeEntities(stripCdata(match[1])).trim();
}

function isSafeHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatDate(rawDate) {
  const timestamp = Date.parse(rawDate);
  if (!Number.isFinite(timestamp)) return null;
  const dateStr = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(timestamp));
  return { dateStr, timestamp };
}

function sanitizeMarkdownTitle(title) {
  return title
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function parseRssItems(xml, maxItems) {
  const items = [];
  const itemRegex = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match;

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const title = sanitizeMarkdownTitle(extractTag(block, 'title'));
    const rawLink = extractTag(block, 'link') || extractTag(block, 'guid');
    const rawDate = extractTag(block, 'pubDate') || extractTag(block, 'dc:date');

    if (!title || !isSafeHttpUrl(rawLink)) continue;

    const parsedDate = rawDate ? formatDate(rawDate) : null;
    if (!parsedDate) continue;

    items.push({
      title,
      link: rawLink,
      dateStr: parsedDate.dateStr,
      timestamp: parsedDate.timestamp,
    });
  }

  items.sort((a, b) => b.timestamp - a.timestamp);
  return items.slice(0, maxItems);
}

async function fetchFeedXml(feedUrls) {
  const errors = [];

  for (const url of feedUrls) {
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        errors.push(`${url}: HTTP ${response.status}`);
        continue;
      }
      const xml = await response.text();
      if (!/<item\b/i.test(xml)) {
        errors.push(`${url}: response did not contain any <item> entries`);
        continue;
      }
      return { xml, source: url };
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`All RSS feeds failed:\n- ${errors.join('\n- ')}`);
}

function replaceMarkedSection(readmeText, replacementBody) {
  const startIdx = readmeText.indexOf(START_MARKER);
  const endIdx = readmeText.indexOf(END_MARKER);

  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(
      `Could not find valid ${START_MARKER} ... ${END_MARKER} markers in README.`,
    );
  }

  const lineEnding = readmeText.includes('\r\n') ? '\r\n' : '\n';
  const before = readmeText.slice(0, startIdx + START_MARKER.length);
  const after = readmeText.slice(endIdx);
  const normalizedBody = replacementBody.replace(/\r?\n/g, lineEnding);

  return `${before}${lineEnding}${normalizedBody}${lineEnding}${after}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const readmePath = resolve(options.readme);
  const currentReadme = readFileSync(readmePath, 'utf8');

  let xml;
  let source;
  if (options.feedFile) {
    const feedPath = resolve(options.feedFile);
    xml = readFileSync(feedPath, 'utf8');
    source = feedPath;
  } else {
    ({ xml, source } = await fetchFeedXml(DEFAULT_FEEDS));
  }

  const posts = parseRssItems(xml, options.max);
  if (posts.length === 0) {
    throw new Error(`No valid RSS <item> entries found in ${source}`);
  }

  const renderedList = posts
    .map((post) => `- \`${post.dateStr}\` — [${post.title}](${post.link})`)
    .join('\n');

  const updatedReadme = replaceMarkedSection(currentReadme, renderedList);

  if (options.dryRun) {
    console.log(`[dry-run] Source: ${source}`);
    console.log(renderedList);
    return;
  }

  if (updatedReadme === currentReadme) {
    console.log(`No changes needed in ${options.readme} (${posts.length} posts from ${source}).`);
    return;
  }

  writeFileSync(readmePath, updatedReadme, 'utf8');
  console.log(`Updated ${options.readme} with ${posts.length} posts from ${source}.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
