"use strict";

const fs = require("fs");
const path = require("path");
const { failure } = require("./ffmpeg.cjs");

function coordinate(point) {
  return Array.isArray(point) && point.length === 2 && point.every(v => Number.isFinite(v) && v >= 0 && v <= 1);
}

function polygon(points) {
  return Array.isArray(points) && points.length >= 3 && points.length <= 20000 && points.every(coordinate);
}

function validateRequest(body, sequence) {
  const { command, index, start, end, point, tolerance = 40 } = body;
  if (!["region", "track"].includes(command) ||
      ![start, index, end].every(Number.isSafeInteger) || start < 0 || start > index ||
      end < index || end >= sequence.frames || !Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > 100 ||
      ((command === "region" || point !== undefined) && !coordinate(point)) ||
      (command === "track" && !polygon(body.path))) {
    throw failure("invalid_options", "请检查识别位置、轮廓与帧范围。");
  }
  const { width, height } = sequence;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
    throw failure("missing_matte_sequence", "原序列缺少有效的图像尺寸。", 409);
  // 文件位置来自已完成任务，面板只发送帧号和归一化坐标。
  return { directory: path.dirname(sequence.path), width, height, index, start, end, point, tolerance,
    polygon: true, path: command === "track" ? body.path : undefined };
}

async function analyzeContour(body, sequence, root, runtime, run, progress) {
  const request = validateRequest(body, sequence);
  const { index, start, end } = request;
  const single = () => ({ frames: [{ index, path: request.path }], stops: [] });
  if (request.path && start === end) return single();
  const { executable, image } = await runtime();
  const scratch = await fs.promises.mkdtemp(path.join(root, "contour-"));
  const input = path.join(scratch, "request.json");
  async function invoke(script) {
    const output = path.join(scratch, script + ".json");
    await fs.promises.writeFile(input, JSON.stringify(request));
    await run(executable, ["-B", "-X", "utf8", path.join(__dirname, script + ".py"), input, output, image], (line, stream) => {
      if (stream !== "stdout" || !line.startsWith("{")) return;
      const state = JSON.parse(line);
      if (Number.isSafeInteger(state.done) && Number.isSafeInteger(state.total))
        progress({ done: state.done, total: state.total });
    });
    const result = JSON.parse(await fs.promises.readFile(output, "utf8"));
    if (result.error) throw failure("contour_unavailable", String(result.error), 422);
    return result;
  }
  try {
    if (!request.path) {
      request.path = (await invoke("matte_region")).path;
      if (!polygon(request.path)) throw failure("contour_unavailable", "未识别到有效的轮廓，请换一个点。", 422);
      if (start === end) return single();
    }
    if (request.path.length * (end - start + 1) > 20000)
      throw failure("contour_limit", "轮廓点过多，请缩小跟踪范围或减少顶点。", 422);
    const { frames, stops } = await invoke("matte_track");
    const first = frames?.[0]?.index;
    if (!Array.isArray(frames) || !Number.isSafeInteger(first) || first < start || first > index ||
        first + frames.length <= index || first + frames.length > end + 1 ||
        frames.some((f, i) => f?.index !== first + i || !polygon(f.path) || f.path.length !== request.path.length))
      throw failure("contour_invalid", "跟踪结果不连续或轮廓无效，未更改原选区。", 422);
    frames[index - first].path = request.path;
    return { frames, stops };
  } finally {
    await fs.promises.rm(scratch, { recursive: true, force: true });
  }
}

module.exports = { analyzeContour };
