require("dotenv").config();

const fs = require("fs");
const path = require("path");
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const multer = require("multer");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");

const PORT = Number(process.env.PORT) || 4444;
const API_KEY = process.env.API_KEY || "";
const API_HOST = process.env.API_HOST || "youtube-mp36.p.rapidapi.com";
const MAX_SOUND_DURATION = Number(process.env.MAX_SOUND_DURATION) || 600;

const ROOT_DIR = __dirname;
const UPLOADS_DIR = path.join(ROOT_DIR, "uploads");
const AUDIO_DIR = path.join(UPLOADS_DIR, "audio");
const RECORD_DIR = path.join(UPLOADS_DIR, "record");

ffmpeg.setFfmpegPath(ffmpegPath);

for (const dir of [UPLOADS_DIR, AUDIO_DIR, RECORD_DIR]) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

app.use(cors({ origin: true }));
app.use(express.json({ limit: "2mb" }));

function sendError(res, statusCode, message) {
    return res.status(statusCode).json({ message });
}

function sanitizeFileName(name) {
    const cleaned = String(name || "untitled")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[<>:"/\\|?*]/g, "")
        .replace(/[^\x20-\x7E]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);

    return cleaned || "untitled";
}

function extractYouTubeId(url) {
    if (!url || typeof url !== "string") {
        return null;
    }

    const patterns = [
        /(?:youtube\.com\/watch\?v=|youtube\.com\/watch\?.+&v=)([a-zA-Z0-9_-]{11})/,
        /youtu\.be\/([a-zA-Z0-9_-]{11})/,
        /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/,
        /youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/
    ];

    for (const pattern of patterns) {
        const match = url.match(pattern);
        if (match) {
            return match[1];
        }
    }

    return null;
}

function ensureStudioDir(baseDir, studioName) {
    const studioDir = path.join(baseDir, sanitizeFileName(studioName));
    if (!fs.existsSync(studioDir)) {
        fs.mkdirSync(studioDir, { recursive: true });
    }
    return studioDir;
}

function uniqueFilePath(dir, fileName) {
    const parsed = path.parse(fileName);
    let candidate = path.join(dir, fileName);
    let index = 1;

    while (fs.existsSync(candidate)) {
        candidate = path.join(dir, `${parsed.name} (${index})${parsed.ext}`);
        index++;
    }

    return candidate;
}

async function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestYoutubeConversion(videoId) {
    return axios.get(`https://${API_HOST}/dl`, {
        params: { id: videoId },
        headers: {
            "Content-Type": "application/json",
            "x-rapidapi-key": API_KEY,
            "x-rapidapi-host": API_HOST
        },
        timeout: 30000
    });
}

async function convertYoutubeToMp3(videoId) {
    const maxAttempts = 30;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const response = await requestYoutubeConversion(videoId);
        const data = response.data || {};

        if (data.status === "ok" && data.link) {
            return data;
        }

        if (data.status === "fail") {
            throw new Error(data.msg || "sound_convert_failed");
        }

        if (data.status === "processing" || data.status === "waiting") {
            await sleep(2000);
            continue;
        }

        if (data.link) {
            return data;
        }

        throw new Error("unable_get");
    }

    throw new Error("sound_processing");
}

async function downloadFile(url, outputPath) {
    const response = await axios.get(url, {
        responseType: "arraybuffer",
        timeout: 120000,
        maxContentLength: 100 * 1024 * 1024
    });

    fs.writeFileSync(outputPath, Buffer.from(response.data));
}

function convertWebmToMp3(inputBuffer, outputPath) {
    return new Promise((resolve, reject) => {
        const tempInput = path.join(UPLOADS_DIR, `temp-${Date.now()}.webm`);
        fs.writeFileSync(tempInput, inputBuffer);

        ffmpeg(tempInput)
            .audioCodec("libmp3lame")
            .format("mp3")
            .on("end", () => {
                fs.unlink(tempInput, () => {});
                resolve();
            })
            .on("error", (error) => {
                fs.unlink(tempInput, () => {});
                reject(error);
            })
            .save(outputPath);
    });
}

function getAudioDuration(filePath) {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(filePath, (error, metadata) => {
            if (error) {
                resolve(0);
                return;
            }
            resolve(Math.floor(metadata.format.duration || 0));
        });
    });
}

app.get("/audio/:studio/:fileName", (req, res) => {
    const filePath = path.join(AUDIO_DIR, sanitizeFileName(req.params.studio), decodeURIComponent(req.params.fileName));
    if (!fs.existsSync(filePath)) {
        return res.status(404).end();
    }
    return res.sendFile(filePath);
});

app.get("/record/:studio/:fileName", (req, res) => {
    const filePath = path.join(RECORD_DIR, sanitizeFileName(req.params.studio), decodeURIComponent(req.params.fileName));
    if (!fs.existsSync(filePath)) {
        return res.status(404).end();
    }
    return res.sendFile(filePath);
});

app.post("/download", async (req, res) => {
    try {
        if (!API_KEY) {
            return sendError(res, 500, "something_went_wrong_yt_api");
        }

        const youtubeUrl = req.body?.url;
        const studioName = req.body?.studio;

        if (!youtubeUrl || !studioName) {
            return sendError(res, 400, "invalid_url");
        }

        const videoId = extractYouTubeId(youtubeUrl);
        if (!videoId) {
            return sendError(res, 400, "invalid_url");
        }

        const conversion = await convertYoutubeToMp3(videoId);
        const duration = Number(conversion.sec || conversion.duration || 0);

        if (duration > MAX_SOUND_DURATION) {
            return sendError(res, 400, "sound_too_long");
        }

        const baseTitle = sanitizeFileName(conversion.title);
        const fileName = `${baseTitle && baseTitle !== "untitled" ? baseTitle : videoId}.mp3`;
        const studioDir = ensureStudioDir(AUDIO_DIR, studioName);
        const outputPath = uniqueFilePath(studioDir, fileName);

        await downloadFile(conversion.link, outputPath);

        return res.json({
            fileName: path.basename(outputPath),
            duration: duration || await getAudioDuration(outputPath),
            message: "download_success"
        });
    } catch (error) {
        console.error("[wais-studio] /download error:", error.message);

        const knownMessages = [
            "invalid_url",
            "unable_get",
            "sound_too_long",
            "sound_processing",
            "sound_convert_failed",
            "something_went_wrong_yt_api"
        ];

        if (knownMessages.includes(error.message)) {
            return sendError(res, 400, error.message);
        }

        return sendError(res, 500, "something_went_wrong");
    }
});

app.post("/upload-record", upload.single("audio"), async (req, res) => {
    try {
        const studioName = req.body?.studio;
        const timeStamp = req.body?.time || `${Date.now()}`;

        if (!studioName || !req.file) {
            return sendError(res, 400, "went_wrong");
        }

        const studioDir = ensureStudioDir(RECORD_DIR, studioName);
        const fileName = `Untitled-Record-${timeStamp}.mp3`;
        const outputPath = path.join(studioDir, fileName);

        await convertWebmToMp3(req.file.buffer, outputPath);

        return res.json({
            duration: await getAudioDuration(outputPath)
        });
    } catch (error) {
        console.error("[wais-studio] /upload-record error:", error.message);
        return sendError(res, 500, "went_wrong");
    }
});

app.post("/upload-export", upload.single("audio"), async (req, res) => {
    try {
        const studioName = req.body?.studio;
        const exportName = req.body?.fileName;
        const timeStamp = req.body?.time || `${Date.now()}`;

        if (!studioName || !exportName || !req.file) {
            return sendError(res, 400, "went_wrong");
        }

        const studioDir = ensureStudioDir(RECORD_DIR, studioName);
        const fileName = `${sanitizeFileName(exportName)}${timeStamp}.mp3`;
        const outputPath = path.join(studioDir, fileName);

        await convertWebmToMp3(req.file.buffer, outputPath);

        return res.json({
            duration: await getAudioDuration(outputPath)
        });
    } catch (error) {
        console.error("[wais-studio] /upload-export error:", error.message);
        return sendError(res, 500, "went_wrong");
    }
});

app.get("/health", (_req, res) => {
    res.json({
        ok: true,
        apiConfigured: Boolean(API_KEY)
    });
});

app.listen(PORT, () => {
    console.log(`[wais-studio] Express server running on http://localhost:${PORT}`);

    if (!API_KEY) {
        console.log("[wais-studio] WARNING: API_KEY is missing. Copy web/express/.env.example to .env and add your RapidAPI key.");
    }
});
