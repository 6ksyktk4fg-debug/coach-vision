FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DB_PATH=/data/vision.db PATH_PREFIX=/vision
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r requirements.txt
ADD https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.1/vision_bundle.mjs /app/static/vision/vision_bundle.mjs
ADD https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.1/wasm/vision_wasm_internal.js /app/static/vision/wasm/vision_wasm_internal.js
ADD https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.1.1/wasm/vision_wasm_internal.wasm /app/static/vision/wasm/vision_wasm_internal.wasm
ADD https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task /app/static/vision/pose_landmarker_lite.task
COPY . /app
RUN test -f /app/static/vision/vision_bundle.mjs \
 && test -f /app/static/vision/wasm/vision_wasm_internal.js \
 && test -f /app/static/vision/wasm/vision_wasm_internal.wasm \
 && test -f /app/static/vision/pose_landmarker_lite.task \
 && chmod -R a+rX /app/static \
 && ls -la /app/static/vision /app/static/vision/wasm \
 && python -c "import app.main"
RUN useradd --create-home --uid 10001 appuser \
 && mkdir -p /data \
 && chown -R appuser:appuser /data /app
USER appuser
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python","-c","import urllib.request;urllib.request.urlopen('http://127.0.0.1:8080/api/health',timeout=5)"]
CMD ["uvicorn","app.main:app","--host","0.0.0.0","--port","8080"]