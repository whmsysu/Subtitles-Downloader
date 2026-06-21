const { contextBridge } = require('electron');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');
const stringSimilarity = require('string-similarity');
const http = require('http');
const https = require('https');

// ---------------------------------------------------------------------------
// All Node.js work lives here in the preload (isolated world). The renderer
// runs with contextIsolation:true / nodeIntegration:false and only sees the
// narrow `electronAPI` surface exposed at the bottom of this file — so an XSS
// in rendered/parsed content can no longer reach `require`, `fs`, etc.
// ---------------------------------------------------------------------------

const VIDEO_EXTS = ['avi', 'mp4', 'mkv', 'rmvb', 'rm', 'asf', 'divx', 'mpg', 'mpeg', 'mpe', 'wmv', 'vob'];

function getExt(filename) {
    const ext = filename.split('.').pop();
    if (ext === filename) return '';
    return ext.toLowerCase();
}

function isValidVideoFile(filepath) {
    return VIDEO_EXTS.includes(getExt(filepath));
}

function getAllFiles(rootPath) {
    let res = [];
    const files = fs.readdirSync(rootPath);
    files.forEach((file) => {
        const pathname = rootPath + '/' + file;
        const stat = fs.lstatSync(pathname);
        if (!stat.isDirectory()) {
            if (isValidVideoFile(pathname)) res.push(pathname);
        } else {
            res = res.concat(getAllFiles(pathname));
        }
    });
    return res;
}

// Expand dropped paths (files or directories) into a flat list of video files.
function collectVideoFiles(paths) {
    const out = [];
    for (const p of paths || []) {
        try {
            const stat = fs.lstatSync(p);
            if (stat.isDirectory()) {
                for (const f of getAllFiles(p)) {
                    out.push({ name: path.basename(f), path: f });
                }
            } else if (isValidVideoFile(p)) {
                out.push({ name: path.basename(p), path: p });
            }
        } catch (err) {
            console.error('collectVideoFiles: cannot read', p, err.message);
        }
    }
    return out;
}

// NOTE: rejectUnauthorized:false is preserved from the original code because
// the subtitle sites (zimuku) have presented invalid certs. This is a known
// weakness tracked for follow-up; it is NOT made worse by moving it here.
function makeHttpRequest(url, headers = {}) {
    return new Promise((resolve, reject) => {
        const urlObj = new URL(url);
        const options = {
            hostname: urlObj.hostname,
            port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
            path: urlObj.pathname + urlObj.search,
            method: 'GET',
            headers: {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                ...headers
            },
            rejectUnauthorized: false,
            timeout: 20000
        };
        const client = urlObj.protocol === 'https:' ? https : http;
        const req = client.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ data, status: res.statusCode, headers: res.headers }));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
        req.end();
    });
}

// Returns true if a matching subtitle already sits next to the video.
function searchLocalSubtitles(filepath) {
    try {
        const videoDir = path.dirname(filepath);
        const videoName = path.basename(filepath, path.extname(filepath));
        const subtitleExts = ['.srt', '.ass', '.ssa', '.sub', '.vtt'];
        for (const ext of subtitleExts) {
            if (fs.existsSync(path.join(videoDir, videoName + ext))) return true;
            const patterns = [
                videoName.replace(/\./g, ' '),
                videoName.split('.')[0],
                videoName.replace(/\.(1080p|720p|480p|BluRay|WEB-DL|HDRip|BRRip)/i, ''),
                videoName.replace(/\.(x264|x265|H264|H265)/i, '')
            ];
            for (const pattern of patterns) {
                if (fs.existsSync(path.join(videoDir, pattern + ext))) return true;
            }
        }
        return false;
    } catch (error) {
        console.error('Local subtitle search error:', error);
        return false;
    }
}

function downloadShooterSub(filepath) {
    return new Promise((resolve) => {
        try {
            const shooter = require('shooter');
            shooter.download(filepath, (err, result) => {
                if (err) {
                    console.log('Shooter error:', err.message);
                    resolve(null);
                } else {
                    resolve(result && result.length > 0 ? result : null);
                }
            });
        } catch (error) {
            console.log('Shooter download failed:', error.message);
            resolve(null);
        }
    });
}

async function downloadZimukuSub(filepath) {
    const filename = path.basename(filepath, path.extname(filepath));
    const searchUrls = [
        `http://www.zimuku.org/search?q=${encodeURIComponent(filename)}`,
        `https://www.zimuku.org/search?q=${encodeURIComponent(filename)}`,
        `http://www.zimuku.org/search?q=${encodeURIComponent(filename.replace(/\./g, ' '))}`,
        `https://www.zimuku.org/search?q=${encodeURIComponent(filename.replace(/\./g, ' '))}`,
        `http://www.zimuku.org/search?q=${encodeURIComponent(filename.split('.')[0])}`,
        `https://www.zimuku.org/search?q=${encodeURIComponent(filename.split('.')[0])}`
    ];

    let response = null;
    let searchUrl = '';
    for (const url of searchUrls) {
        try {
            response = await makeHttpRequest(url, {
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
                'Connection': 'keep-alive',
                'Upgrade-Insecure-Requests': '1'
            });
            searchUrl = url;
            break;
        } catch (error) {
            console.log('Search URL failed:', url, error.message);
        }
    }
    if (!response) throw new Error('无法访问字幕搜索网站');

    const $ = cheerio.load(response.data);
    const subtitleLinks = [];
    const selectors = ['.subtitle-item a', '.search-result a', '.result-item a', 'a[href*="/detail/"]', 'a[href*="/sub/"]'];
    for (const selector of selectors) {
        $(selector).each((i, element) => {
            const href = $(element).attr('href');
            if (href && (href.includes('/detail/') || href.includes('/sub/'))) {
                const fullUrl = href.startsWith('http') ? href : 'https://www.zimuku.org' + href;
                if (!subtitleLinks.includes(fullUrl)) subtitleLinks.push(fullUrl);
            }
        });
        if (subtitleLinks.length > 0) break;
    }
    if (subtitleLinks.length === 0) throw new Error('未找到匹配的字幕，请检查文件名或尝试其他字幕源');

    const detailUrl = subtitleLinks[0];
    const detailResponse = await axios.get(detailUrl, {
        timeout: 20000,
        httpsAgent: new https.Agent({ rejectUnauthorized: false, secureProtocol: 'TLSv1_2_method' }),
        headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Connection': 'keep-alive',
            'Referer': searchUrl
        }
    });

    const $detail = cheerio.load(detailResponse.data);
    let downloadLink = null;
    const downloadSelectors = ['.download a', '.downbtn a', 'a[href*="download"]', 'a[href*=".srt"]', 'a[href*=".ass"]', 'a[href*=".sub"]'];
    for (const selector of downloadSelectors) {
        const link = $detail(selector).first().attr('href');
        if (link) { downloadLink = link; break; }
    }
    if (!downloadLink) throw new Error('无法获取下载链接，网站结构可能已改变');

    const fullDownloadUrl = downloadLink.startsWith('http') ? downloadLink : 'https://www.zimuku.org' + downloadLink;
    const subtitleResponse = await axios.get(fullDownloadUrl, {
        timeout: 30000,
        responseType: 'stream',
        httpsAgent: new https.Agent({ rejectUnauthorized: false, secureProtocol: 'TLSv1_2_method' }),
        headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
            'Accept': '*/*',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Connection': 'keep-alive',
            'Referer': detailUrl
        }
    });

    const subtitlePath = path.join(path.dirname(filepath), filename + '.srt');
    const writer = fs.createWriteStream(subtitlePath);
    subtitleResponse.data.pipe(writer);
    return new Promise((resolve, reject) => {
        writer.on('finish', resolve);
        writer.on('error', reject);
    });
}

// Orchestrator: Shooter -> Zimuku -> local search. Mirrors the original
// downloadSubtitleForFile chain, minus the React state updates (those stay in
// the renderer, driven by the returned result).
async function downloadSubtitle(videoPath) {
    const shooterResult = await downloadShooterSub(videoPath);
    if (shooterResult) return { status: 'downloaded', source: 'shooter' };

    try {
        await downloadZimukuSub(videoPath);
        return { status: 'downloaded', source: 'zimuku' };
    } catch (zimukuError) {
        console.log('Zimuku failed, trying local search:', zimukuError.message);
        if (searchLocalSubtitles(videoPath)) return { status: 'downloaded', source: 'local' };
        throw new Error('找不到匹配的字幕文件');
    }
}

contextBridge.exposeInMainWorld('electronAPI', {
    collectVideoFiles: (paths) => collectVideoFiles(paths),
    downloadSubtitle: (videoPath) => downloadSubtitle(videoPath)
});
