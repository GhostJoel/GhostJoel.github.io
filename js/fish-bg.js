/* 背景互动鱼：自动去掉透明留白、按透明像素命中、按凸包做边缘碰撞、拖拽/抛掷/反弹 */
(function () {
  'use strict';

  if (window.__fishBgLoaded) return;
  window.__fishBgLoaded = true;

  // 想加鱼就在这里加一条；length 是鱼身主轴显示长度（CSS px），speed 是平时游动速度（px/s）
  // headAngle 可选：原图里鱼头朝向（度，屏幕坐标，x 向右、y 向下）；不写时默认按“鱼头朝左”推算
  var FISH_CONFIG = [
    {
      src: '/images/fish/fish.anchovy_512.png',
      length: 150,
      speed: 26
    },
    {
      src: '/images/fish/whatisthis.png',
      length: 112,
      speed: 21
    }
  ];

  var ALPHA_THRESHOLD = 16;
  var RESTITUTION = 0.82;
  var MAX_THROW_SPEED = 1400;

  var canvas = document.createElement('canvas');
  canvas.id = 'fish-bg';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:89;pointer-events:none;display:block;';
  document.body.insertBefore(canvas, document.body.firstChild);
  var ctx = canvas.getContext('2d', { alpha: true });
  var cursorStyle = document.createElement('style');
  cursorStyle.textContent = 'html.fish-bg-grab, html.fish-bg-grab * { cursor: grab !important; } html.fish-bg-grabbing, html.fish-bg-grabbing * { cursor: grabbing !important; }';
  document.head.appendChild(cursorStyle);

  var W = 0;
  var H = 0;
  var DPR = 1;
  var fishes = [];
  var drag = null;
  var lastTime = 0;
  var hidden = !!document.hidden;
  var rafId = 0;
  var running = false;
  var suppressClickUntil = 0;

  function nowMs () { return performance.now(); }
  function rand (min, max) { return min + Math.random() * (max - min); }
  function deg (d) { return d * Math.PI / 180; }

  function cross (o, a, b) {
    return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }

  function convexHull (points) {
    if (points.length <= 1) return points.slice();
    points.sort(function (a, b) {
      return a.x === b.x ? a.y - b.y : a.x - b.x;
    });
    var lower = [];
    var i;
    var p;
    for (i = 0; i < points.length; i++) {
      p = points[i];
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    var upper = [];
    for (i = points.length - 1; i >= 0; i--) {
      p = points[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  // 分析图片：精确 alpha bbox、透明像素掩码（给点击判定用）、凸包（给边缘碰撞用）、主轴
  function analyzeImage (img) {
    var w = img.naturalWidth;
    var h = img.naturalHeight;
    var tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    var tctx = tmp.getContext('2d', { willReadFrequently: true });
    tctx.drawImage(img, 0, 0);
    var data = tctx.getImageData(0, 0, w, h).data;

    var minX = w;
    var minY = h;
    var maxX = -1;
    var maxY = -1;
    var step = Math.max(1, Math.round(Math.max(w, h) / 256));
    var points = [];
    var x;
    var y;
    var i;

    for (y = 0; y < h; y++) {
      for (x = 0; x < w; x++) {
        var a = data[(y * w + x) * 4 + 3];
        if (a <= ALPHA_THRESHOLD) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x % step === 0 && y % step === 0) points.push({ x: x, y: y });
      }
    }
    if (maxX < 0) return null;

    var cw = maxX - minX + 1;
    var ch = maxY - minY + 1;
    var alpha = new Uint8Array(cw * ch);
    for (y = 0; y < ch; y++) {
      for (x = 0; x < cw; x++) {
        alpha[y * cw + x] = data[((y + minY) * w + (x + minX)) * 4 + 3];
      }
    }

    // 用采样点算主轴，避免把大片透明区域算进去
    var n = points.length;
    var sx = 0;
    var sy = 0;
    for (i = 0; i < n; i++) { sx += points[i].x; sy += points[i].y; }
    var mx = sx / n;
    var my = sy / n;
    var sxx = 0;
    var syy = 0;
    var sxy = 0;
    for (i = 0; i < n; i++) {
      var dx = points[i].x - mx;
      var dy = points[i].y - my;
      sxx += dx * dx;
      syy += dy * dy;
      sxy += dx * dy;
    }
    var pcaAngle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    var ux = Math.cos(pcaAngle);
    var uy = Math.sin(pcaAngle);
    var pMin = Infinity;
    var pMax = -Infinity;
    for (i = 0; i < n; i++) {
      var px = points[i].x - mx;
      var py = points[i].y - my;
      var proj = px * ux + py * uy;
      if (proj < pMin) pMin = proj;
      if (proj > pMax) pMax = proj;
    }

    var cx = (minX + maxX) / 2;
    var cy = (minY + maxY) / 2;
    var hull = convexHull(points.map(function (pt) {
      return { x: pt.x - cx, y: pt.y - cy };
    }));

    // 默认把鱼头当作朝左：主轴上 x 分量为正时反向
    var faceAngle = ux > 0 ? pcaAngle + Math.PI : pcaAngle;

    return {
      img: img,
      sx: minX,
      sy: minY,
      sw: cw,
      sh: ch,
      alpha: alpha,
      hull: hull,
      majorExtent: Math.max(1, pMax - pMin),
      defaultFaceAngle: faceAngle
    };
  }

  function getBounds (fish) {
    var cos = Math.cos(fish.rotation);
    var sin = Math.sin(fish.rotation);
    var minX = Infinity;
    var maxX = -Infinity;
    var minY = Infinity;
    var maxY = -Infinity;
    for (var i = 0; i < fish.hull.length; i++) {
      var hx = fish.hull[i].x * fish.scale;
      var hy = fish.hull[i].y * fish.scale;
      var x = hx * cos - hy * sin;
      var y = hx * sin + hy * cos;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (!isFinite(minX)) return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
    return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
  }

  function clampPosition (fish) {
    var b = getBounds(fish);
    var loX = -b.minX;
    var hiX = W - b.maxX;
    var loY = -b.minY;
    var hiY = H - b.maxY;
    fish.x = loX <= hiX ? Math.min(Math.max(fish.x, loX), hiX) : W / 2;
    fish.y = loY <= hiY ? Math.min(Math.max(fish.y, loY), hiY) : H / 2;
  }

  function hitTest (fish, x, y) {
    var dx = x - fish.x;
    var dy = y - fish.y;
    var cos = Math.cos(-fish.rotation);
    var sin = Math.sin(-fish.rotation);
    var lx = (dx * cos - dy * sin) / fish.scale + fish.sw / 2;
    var ly = (dx * sin + dy * cos) / fish.scale + fish.sh / 2;
    if (lx < 0 || ly < 0 || lx >= fish.sw || ly >= fish.sh) return false;
    var ix = Math.floor(lx);
    var iy = Math.floor(ly);
    return fish.alpha[iy * fish.sw + ix] > ALPHA_THRESHOLD;
  }

  function fishAt (x, y) {
    for (var i = fishes.length - 1; i >= 0; i--) {
      if (hitTest(fishes[i], x, y)) return fishes[i];
    }
    return null;
  }

  function pointerVelocity (samples) {
    if (samples.length < 2) return { vx: 0, vy: 0 };
    var last = samples[samples.length - 1];
    var tNow = last.t;
    if (tNow - samples[samples.length - 2].t > 90) return { vx: 0, vy: 0 };
    var first = samples[0];
    for (var i = samples.length - 2; i >= 0; i--) {
      if (tNow - samples[i].t >= 70) {
        first = samples[i];
        break;
      }
    }
    var dt = (last.t - first.t) / 1000;
    if (dt < 0.01) return { vx: 0, vy: 0 };
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt
    };
  }

  function updateCursor (x, y) {
    if (drag) return;
    document.documentElement.classList.toggle('fish-bg-grab', !!fishAt(x, y));
  }

  function onPointerDown (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    var fish = fishAt(e.clientX, e.clientY);
    if (!fish) {
      suppressClickUntil = 0;
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    suppressClickUntil = nowMs() + 600;

    fish.dragging = true;
    fish.vx = 0;
    fish.vy = 0;
    drag = {
      fish: fish,
      pointerId: e.pointerId,
      offsetX: fish.x - e.clientX,
      offsetY: fish.y - e.clientY,
      samples: [{ x: e.clientX, y: e.clientY, t: nowMs() }]
    };
    document.documentElement.classList.remove('fish-bg-grab');
    document.documentElement.classList.add('fish-bg-grabbing');
  }

  function onPointerMove (e) {
    if (drag) {
      if (e.pointerId !== drag.pointerId) return;
      e.preventDefault();
      var fish = drag.fish;
      fish.x = e.clientX + drag.offsetX;
      fish.y = e.clientY + drag.offsetY;
      clampPosition(fish);

      drag.samples.push({ x: e.clientX, y: e.clientY, t: nowMs() });
      while (drag.samples.length > 2 && nowMs() - drag.samples[0].t > 120) drag.samples.shift();

      var vel = pointerVelocity(drag.samples);
      var speed = Math.hypot(vel.vx, vel.vy);
      if (speed > 30) {
        var desired = Math.atan2(vel.vy, vel.vx) - fish.headAngle;
        fish.rotation = turnToward(fish.rotation, desired, 0.18);
        clampPosition(fish);
      }
      return;
    }
    if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
      updateCursor(e.clientX, e.clientY);
    }
  }

  function endDrag (e, cancelled) {
    if (!drag) return;
    if (e.pointerId !== undefined && e.pointerId !== drag.pointerId) return;
    var fish = drag.fish;
    var samples = drag.samples;
    samples.push({ x: e.clientX, y: e.clientY, t: nowMs() });
    var vel = pointerVelocity(samples);
    var speed = Math.hypot(vel.vx, vel.vy);
    if (speed > MAX_THROW_SPEED) {
      var k = MAX_THROW_SPEED / speed;
      vel.vx *= k;
      vel.vy *= k;
      speed = MAX_THROW_SPEED;
    }
    if (cancelled || speed < 15) {
      fish.vx = 0;
      fish.vy = 0;
      fish.targetHeading = fish.rotation + fish.headAngle;
    } else {
      fish.vx = vel.vx;
      fish.vy = vel.vy;
      fish.targetHeading = Math.atan2(vel.vy, vel.vx);
    }
    fish.nextWanderAt = nowMs() + rand(900, 1800);
    fish.dragging = false;
    drag = null;
    document.documentElement.classList.remove('fish-bg-grabbing', 'fish-bg-grab');
    if (e.preventDefault) e.preventDefault();
  }

  function onPointerUp (e) { endDrag(e, false); }
  function onPointerCancel (e) { endDrag(e, true); }

  function onTouchStart (e) {
    if (e.touches.length !== 1) return;
    var t = e.touches[0];
    if (fishAt(t.clientX, t.clientY)) e.preventDefault();
  }

  function onClickCapture (e) {
    if (nowMs() < suppressClickUntil) {
      suppressClickUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function angleDiff (from, to) {
    var d = (to - from) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return d;
  }

  function turnToward (current, target, maxStep) {
    var d = angleDiff(current, target);
    if (Math.abs(d) <= maxStep) return target;
    return current + (d > 0 ? maxStep : -maxStep);
  }

  function updateFish (fish, dt, time) {
    if (fish.dragging) return;

    var speed = Math.hypot(fish.vx, fish.vy);

    if (speed > fish.baseSpeed * 1.15) {
      // 被抛出后在水里逐渐减速
      var dragK = Math.exp(-1.8 * dt);
      fish.vx *= dragK;
      fish.vy *= dragK;
    } else {
      // 平时巡游：随机换方向，平滑转向
      if (!fish.nextWanderAt || time >= fish.nextWanderAt) {
        fish.targetHeading = rand(0, Math.PI * 2);
        fish.nextWanderAt = time + rand(1800, 4500);
      }
      var tvx = Math.cos(fish.targetHeading) * fish.baseSpeed;
      var tvy = Math.sin(fish.targetHeading) * fish.baseSpeed;
      var steer = Math.min(1, dt * 1.15);
      fish.vx += (tvx - fish.vx) * steer;
      fish.vy += (tvy - fish.vy) * steer;
    }

    speed = Math.hypot(fish.vx, fish.vy);
    if (speed > 3) {
      var desiredRotation = Math.atan2(fish.vy, fish.vx) - fish.headAngle;
      fish.rotation = turnToward(fish.rotation, desiredRotation, dt * 5.5);
    }

    fish.x += fish.vx * dt;
    fish.y += fish.vy * dt;

    var b = getBounds(fish);
    var collided = false;

    if (fish.x + b.minX < 0) {
      fish.x = -b.minX;
      if (fish.vx < 0) {
        fish.vx = -fish.vx * RESTITUTION;
        collided = true;
      }
    }
    if (fish.x + b.maxX > W) {
      fish.x = W - b.maxX;
      if (fish.vx > 0) {
        fish.vx = -fish.vx * RESTITUTION;
        collided = true;
      }
    }
    if (fish.y + b.minY < 0) {
      fish.y = -b.minY;
      if (fish.vy < 0) {
        fish.vy = -fish.vy * RESTITUTION;
        collided = true;
      }
    }
    if (fish.y + b.maxY > H) {
      fish.y = H - b.maxY;
      if (fish.vy > 0) {
        fish.vy = -fish.vy * RESTITUTION;
        collided = true;
      }
    }

    if (collided) {
      fish.targetHeading = Math.atan2(fish.vy, fish.vx);
      fish.nextWanderAt = time + rand(900, 2200);
    }
  }

  function drawFish (fish) {
    ctx.save();
    ctx.translate(fish.x, fish.y);
    ctx.rotate(fish.rotation);
    var dw = fish.sw * fish.scale;
    var dh = fish.sh * fish.scale;
    ctx.drawImage(fish.img, fish.sx, fish.sy, fish.sw, fish.sh, -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
  }

  function draw () {
    ctx.clearRect(0, 0, W, H);
    var i;
    for (i = 0; i < fishes.length; i++) {
      if (!drag || fishes[i] !== drag.fish) drawFish(fishes[i]);
    }
    if (drag) drawFish(drag.fish);
  }

  function tick (time) {
    if (!running) return;
    rafId = requestAnimationFrame(tick);
    if (hidden) {
      lastTime = 0;
      return;
    }
    var now = time || nowMs();
    var dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0;
    lastTime = now;
    for (var i = 0; i < fishes.length; i++) updateFish(fishes[i], dt, now);
    draw();
  }

  function resize () {
    W = window.innerWidth;
    H = window.innerHeight;
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(W * DPR));
    canvas.height = Math.max(1, Math.round(H * DPR));
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.imageSmoothingEnabled = true;
    if (ctx.imageSmoothingQuality) ctx.imageSmoothingQuality = 'high';
    for (var i = 0; i < fishes.length; i++) clampPosition(fishes[i]);
  }

  function start () {
    if (running) return;
    running = true;
    rafId = requestAnimationFrame(tick);
  }

  function addFish (cfg, index) {
    var img = new Image();
    img.decoding = 'async';
    img.onload = function () {
      var info;
      try {
        info = analyzeImage(img);
      } catch (err) {
        console.warn('[fish-bg] 图片分析失败（跨域？）', cfg.src, err);
        return;
      }
      if (!info) return;

      var fish = {
        img: info.img,
        sx: info.sx,
        sy: info.sy,
        sw: info.sw,
        sh: info.sh,
        alpha: info.alpha,
        hull: info.hull,
        scale: cfg.length / info.majorExtent,
        baseSpeed: cfg.speed || 24,
        headAngle: cfg.headAngle !== undefined ? deg(cfg.headAngle) : info.defaultFaceAngle,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        rotation: 0,
        targetHeading: 0,
        nextWanderAt: 0,
        dragging: false
      };

      var heading = rand(0, Math.PI * 2);
      fish.targetHeading = heading;
      fish.vx = Math.cos(heading) * fish.baseSpeed;
      fish.vy = Math.sin(heading) * fish.baseSpeed;
      fish.rotation = heading - fish.headAngle;

      var b = getBounds(fish);
      var loX = -b.minX;
      var hiX = W - b.maxX;
      var loY = -b.minY;
      var hiY = H - b.maxY;
      fish.x = loX <= hiX ? rand(loX, hiX) : W / 2;
      fish.y = loY <= hiY ? rand(loY, hiY) : H / 2;
      fish.nextWanderAt = nowMs() + rand(1200, 3000);

      fishes.push(fish);
      start();
    };
    img.onerror = function () {
      console.warn('[fish-bg] 图片加载失败', cfg.src);
    };
    img.src = cfg.src;
  }

  document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: false });
  document.addEventListener('click', onClickCapture, { capture: true, passive: false });
  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', onPointerUp, { passive: false });
  window.addEventListener('pointercancel', onPointerCancel, { passive: false });
  document.addEventListener('touchstart', onTouchStart, { capture: true, passive: false });
  window.addEventListener('blur', function () {
    document.documentElement.classList.remove('fish-bg-grab');
    if (drag) endDrag({ clientX: drag.fish.x - drag.offsetX, clientY: drag.fish.y - drag.offsetY, pointerId: drag.pointerId }, true);
  });
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', function () {
    hidden = !!document.hidden;
    if (!hidden) lastTime = 0;
  });

  resize();
  for (var i = 0; i < FISH_CONFIG.length; i++) addFish(FISH_CONFIG[i], i);

  // 调试/测试用
  window.__fishBg = {
    fishes: fishes,
    canvas: canvas,
    hitTest: hitTest,
    getBounds: getBounds
  };
})();
