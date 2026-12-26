import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { MediaGenerator } from "../media-gen.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MP4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);

let dataDir;
let upstream;
let origin;
let seen;
let routes;
let media;

/** A promise that the test settles itself, to hold a response back. */
function gate() {
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function until(check) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for a condition");
}

function newGenerator() {
  return new MediaGenerator({
    dataDir,
    getMediaConfig: () => ({
      imageProvider: "custom",
      imageEndpoint: `${origin}/v1`,
      imageModel: "mock-image",
      videoProvider: "custom",
      videoEndpoint: `${origin}/v1`,
      videoKey: "sk-video",
      videoModel: "mock-video",
    }),
    getCredential: () => null,
  });
}

const count = (key) => seen.filter((entry) => entry.key === key).length;
const filesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

const SUBMIT = "POST /v1/videos/generations";
const STATUS = "GET /v1/videos/generations/job-1";
const DELETE = "DELETE /v1/videos/generations/job-1";
const FILE = "GET /files/job-1.mp4";
const finished = () => ({ json: { status: "completed", video_url: `${origin}/files/job-1.mp4` } });

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cineforge-media-test-"));
  seen = [];
  routes = {
    [SUBMIT]: () => ({ json: { id: "job-1", status: "queued" } }),
    [STATUS]: () => ({ json: { status: "processing" } }),
    [DELETE]: () => ({ json: {} }),
    [FILE]: () => ({ body: MP4 }),
  };
  upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const key = `${req.method} ${req.url}`;
    seen.push({ key, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() });
    const reply = (await routes[key]?.()) ?? { status: 404 };
    res.writeHead(reply.status ?? 200);
    res.end(reply.json ? JSON.stringify(reply.json) : reply.body);
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${upstream.address().port}`;
  media = newGenerator();
});

afterEach(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("cancelling an image in flight returns cancelled and writes no file", async () => {
  const held = gate();
  routes["POST /v1/images/generations"] = async () => {
    await held.opened;
    return { json: { data: [{ b64_json: PNG.toString("base64") }] } };
  };
  const running = media.generateImage({ prompt: "雨夜", requestId: "req-1" });
  await until(() => count("POST /v1/images/generations") === 1);
  assert.equal((await media.cancel({ requestId: "req-1" })).status, "cancelled");
  const image = await running;
  assert.equal(image.status, "cancelled");
  assert.equal(image.remoteCancelled, false);
  held.open();
  assert.deepEqual(filesIn(media.imagesDir), []);
  assert.equal(media.requests.size, 0);
});

test("a cancel that arrives before its request keeps it from being sent", async () => {
  await media.cancel({ requestId: "req-1" });
  await media.cancel({ requestId: "req-2" });
  const image = await media.generateImage({ prompt: "雨夜", requestId: "req-1" });
  const video = await media.generateVideo({ prompt: "推进", requestId: "req-2" });
  assert.equal(image.status, "cancelled");
  assert.equal(image.remoteCancelled, undefined);
  assert.deepEqual(video, { status: "cancelled" });
  assert.deepEqual(seen, []);
});

test("cancelling a video sends DELETE, persists, and later polls stay local", async () => {
  await media.generateVideo({ prompt: "推进" });
  const cancelled = await media.cancel({ jobId: "job-1" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.remoteCancelled, true);
  assert.equal(seen.find((entry) => entry.key === DELETE).auth, "Bearer sk-video");

  const reopened = newGenerator();
  assert.equal((await reopened.getVideoStatus("job-1")).status, "cancelled");
  assert.equal(count(STATUS), 0);
});

test("a video is cancelled locally even when the upstream refuses", async () => {
  routes[DELETE] = () => ({ status: 405 });
  await media.generateVideo({ prompt: "推进" });
  const cancelled = await media.cancel({ jobId: "job-1" });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.remoteCancelled, false);
  assert.equal((await media.getVideoStatus("job-1")).status, "cancelled");
});

test("a cancel during the submit cancels the job once its id is known", async () => {
  const held = gate();
  routes[SUBMIT] = async () => {
    await held.opened;
    return { json: { id: "job-1", status: "queued" } };
  };
  const running = media.generateVideo({ prompt: "推进", requestId: "req-1" });
  await until(() => count(SUBMIT) === 1);
  await media.cancel({ requestId: "req-1" });
  assert.equal(count(DELETE), 0);
  held.open();
  const job = await running;
  assert.equal(job.jobId, "job-1");
  assert.equal(job.status, "cancelled");
  assert.equal(job.remoteCancelled, true);
  assert.equal(count(DELETE), 1);
});

test("a video that was finished on submit does not appear after a cancel", async () => {
  for (const heldRoute of [SUBMIT, FILE]) {
    const held = gate();
    routes[SUBMIT] = () => ({ json: { id: "job-1", ...finished().json } });
    routes[FILE] = () => ({ body: MP4 });
    const reply = routes[heldRoute];
    routes[heldRoute] = async () => {
      await held.opened;
      return reply();
    };
    seen = [];
    const running = media.generateVideo({ prompt: "推进", requestId: "req-1" });
    await until(() => count(heldRoute) === 1);
    await media.cancel({ requestId: "req-1" });
    held.open();
    const job = await running;
    assert.equal(job.status, "cancelled");
    assert.equal(job.remoteCancelled, false);
    assert.equal((await newGenerator().getVideoStatus("job-1")).status, "cancelled");
    assert.deepEqual(filesIn(media.videosDir), []);
  }
});

test("a cancel during a status query or a download is not overwritten", async () => {
  for (const heldRoute of [STATUS, FILE]) {
    const held = gate();
    routes[STATUS] = finished;
    const reply = routes[heldRoute];
    routes[heldRoute] = async () => {
      await held.opened;
      return reply();
    };
    media.jobs.clear();
    seen = [];
    await media.generateVideo({ prompt: "推进" });
    const polling = media.getVideoStatus("job-1");
    await until(() => count(heldRoute) === 1);
    await media.cancel({ jobId: "job-1" });
    held.open();
    assert.equal((await polling).status, "cancelled");
    assert.equal((await media.getVideoStatus("job-1")).status, "cancelled");
    assert.deepEqual(filesIn(media.videosDir), []);
    routes[FILE] = () => ({ body: MP4 });
  }
});

test("cancelling a finished video leaves it alone", async () => {
  routes[STATUS] = finished;
  await media.generateVideo({ prompt: "推进" });
  const done = await media.getVideoStatus("job-1");
  assert.equal(done.status, "completed");
  assert.deepEqual(await media.cancel({ jobId: "job-1" }), done);
  assert.equal(count(DELETE), 0);
  assert.ok(fs.existsSync(done.filePath));
});

test("a failed download is an error of the poll, and the next one tries again with a fresh link", async () => {
  routes[STATUS] = finished;
  routes[FILE] = () => ({ status: 503 });
  await media.generateVideo({ prompt: "推进" });
  await assert.rejects(media.getVideoStatus("job-1"), { status: 502 });
  await assert.rejects(media.getVideoStatus("job-1"), { status: 502 });

  routes[FILE] = () => ({ status: 403 });
  routes["GET /files/fresh.mp4"] = () => ({ body: MP4 });
  routes[STATUS] = () => ({
    json: { status: "completed", video_url: `${origin}/files/fresh.mp4` },
  });
  const done = await newGenerator().getVideoStatus("job-1");
  assert.equal(done.status, "completed");
  assert.equal(done.error, "");
  assert.deepEqual(fs.readFileSync(done.filePath), MP4);
});

test("a finished video in the submit response also survives a failed download", async () => {
  routes[SUBMIT] = () => ({ json: { video_url: `${origin}/files/job-1.mp4` } });
  routes[FILE] = () => ({ status: 500 });
  const job = await media.generateVideo({ prompt: "推进" });
  assert.equal(job.status, "processing");
  await assert.rejects(media.getVideoStatus(job.jobId), { status: 502 });
  routes[FILE] = () => ({ body: MP4 });
  assert.equal((await media.getVideoStatus(job.jobId)).status, "completed");
});

test("an unfinished job that nobody can ask about ends as failed", async () => {
  routes[SUBMIT] = () => ({ json: { status: "queued", url: `${origin}/files/job-1.mp4` } });
  const job = await media.generateVideo({ prompt: "推进" });
  assert.equal(job.status, "queued");
  const failed = await media.getVideoStatus(job.jobId);
  assert.equal(failed.status, "failed");
  assert.ok(failed.error);
});

test("a download the upstream refuses fails the job", async () => {
  routes[STATUS] = finished;
  routes[FILE] = () => ({ status: 404 });
  await media.generateVideo({ prompt: "推进" });
  const failed = await media.getVideoStatus("job-1");
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /404/);
});

test("a url in an unfinished job is not downloaded", async () => {
  routes[STATUS] = () => ({ json: { status: "processing", url: `${origin}/files/job-1.mp4` } });
  await media.generateVideo({ prompt: "推进" });
  await media.getVideoStatus("job-1");
  assert.equal((await media.getVideoStatus("job-1")).status, "processing");
  assert.equal(count(FILE), 0);
});

test("a job that is unknown here or gone upstream ends as failed", async () => {
  assert.deepEqual(await media.getVideoStatus("job-x"), {
    jobId: "job-x",
    status: "failed",
    error: "视频任务记录已丢失",
  });

  routes[STATUS] = () => ({ status: 404 });
  await media.generateVideo({ prompt: "推进" });
  await assert.rejects(media.getVideoStatus("job-1"), { status: 404 });
  media.jobs.get("job-1").createdAt -= 11 * 60_000;
  assert.equal((await media.getVideoStatus("job-1")).status, "failed");
  routes[STATUS] = () => ({ status: 410 });
  await media.generateVideo({ prompt: "推进" });
  assert.equal((await media.getVideoStatus("job-1")).status, "failed");
});

test("a hostile job id stays inside the videos folder", async () => {
  for (const id of ["../../escape", "..", ".hidden", "a/b", "x".repeat(300)]) {
    routes[SUBMIT] = () => ({
      json: { id, status: "completed", video_url: `${origin}/files/job-1.mp4` },
    });
    const job = await media.generateVideo({ prompt: "推进" });
    assert.equal(job.jobId, id);
    assert.equal(path.dirname(job.filePath), media.videosDir);
    assert.match(path.basename(job.filePath), /^[0-9a-f]{64}\.mp4$/);
    assert.ok(fs.existsSync(job.filePath));
  }
});

test("the first frame is sent as payload.image", async () => {
  await media.generateVideo({ prompt: "推进", imageBase64: "data:image/png;base64,AAAA" });
  assert.equal(JSON.parse(seen[0].body).image, "data:image/png;base64,AAAA");
});
