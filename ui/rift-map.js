'use strict';

// The map is an original schematic. The same projection is used for terrain,
// markers, and the coordinates on the route graph returned by the service.
(() => {
  const SIZE = 360;
  const scale = 1.68;
  const project = ({ x, y }) => ({ x: 12 + (x + y) * scale, y: 180 + (y - x) * scale });

  function line(ctx, points, color, width) {
    ctx.beginPath();
    points.forEach(({ x, y }, index) => index ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  }

  function ground(ctx) {
    ctx.save();
    ctx.transform(scale, -scale, scale, scale, 12, 180);
    ctx.fillStyle = '#152331';
    ctx.fillRect(0, 0, 100, 100);
    const woods = [
      [[10,25],[19,23],[22,32],[19,39],[24,49],[36,53],[41,62],[33,68],[19,61],[12,46]],
      [[25,70],[32,67],[43,70],[49,77],[61,80],[74,89],[58,92],[42,88],[28,80]],
      [[32,38],[37,36],[45,44],[41,50],[34,47]],
      [[48,56],[53,56],[64,66],[60,72],[51,66]],
    ];
    for (const mirrored of [false, true]) {
      for (const polygon of woods) {
        ctx.beginPath();
        polygon.forEach(([x, y], i) => {
          const point = mirrored ? [100 - x, 100 - y] : [x, y];
          if (i) ctx.lineTo(...point);
          else ctx.moveTo(...point);
        });
        ctx.closePath();
        ctx.fillStyle = mirrored ? '#2c2933' : '#243748';
        ctx.fill();
      }
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const river = [{x: 2,y: 2},{x: 19,y: 19},{x: 30,y: 31},{x: 50,y: 50},{x: 70,y: 69},{x: 81,y: 81},{x: 98,y: 98}];
    line(ctx, river, '#213f50', 8);
    line(ctx, river, '#2a4b5d', 3.8);
    line(ctx, [{x: 7,y: 93},{x: 7,y: 14},{x: 14,y: 7},{x: 93,y: 7}], '#48505c', 2.4);
    line(ctx, [{x: 7,y: 93},{x: 86,y: 93},{x: 93,y: 86},{x: 93,y: 7}], '#48505c', 2.4);
    line(ctx, [{x: 7,y: 93},{x: 93,y: 7}], '#4a5361', 2.4);

    for (const [x, y] of [[36,25],[64,75]]) {
      ctx.beginPath();
      ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.fillStyle = '#192738';
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = '#526070';
      ctx.stroke();
    }
    for (const [x, y, color] of [[9,91,'#2d4d65'],[91,9,'#623d46']]) {
      ctx.fillStyle = color;
      ctx.fillRect(x - 5, y - 5, 10, 10);
      ctx.strokeStyle = '#8792a4';
      ctx.lineWidth = 0.65;
      ctx.strokeRect(x - 5, y - 5, 10, 10);
    }
    ctx.lineWidth = 0.65;
    ctx.strokeStyle = '#748396';
    ctx.strokeRect(0, 0, 100, 100);
    ctx.restore();
  }

  function drawArrows(ctx, points) {
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1];
      const to = points[i];
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const length = Math.hypot(dx, dy);
      if (length < 18) continue;
      const x = from.x + dx * 0.63;
      const y = from.y + dy * 0.63;
      const angle = Math.atan2(dy, dx);
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.beginPath();
      ctx.moveTo(5, 0);
      ctx.lineTo(-3, -3.8);
      ctx.lineTo(-3, 3.8);
      ctx.closePath();
      ctx.fillStyle = '#f6d388';
      ctx.fill();
      ctx.restore();
    }
  }

  function draw(canvas, graph, stops, origin, team) {
    const ctx = canvas.getContext('2d');
    ctx.setTransform(canvas.width / SIZE, 0, 0, canvas.height / SIZE, 0, 0);
    ctx.clearRect(0, 0, SIZE, SIZE);
    ground(ctx);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const points = new Map(graph.map(point => [point.id, project(point)]));
    ctx.fillStyle = '#a6bdd3';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(team ? `빨강 · ${team === 'CHAOS' ? '아군' : '적군'}` : '빨강 진영', 180, 65);
    ctx.fillText(team ? `파랑 · ${team === 'ORDER' ? '아군' : '적군'}` : '파랑 진영', 180, 305);

    // Each stored stop path includes Dijkstra's intermediate river junctions.
    const route = stops.flatMap((stop, index) => index ? stop.path.slice(1) : stop.path).map(id => points.get(id)).filter(Boolean);
    if (route.length > 1) {
      line(ctx, route, '#091424', 6);
      line(ctx, route, '#f6d388', 2.5);
      drawArrows(ctx, route);
    }
    const start = points.get(origin);
    if (start) {
      ctx.beginPath();
      ctx.arc(start.x, start.y, 11.7, 0, Math.PI * 2);
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = '#f5f8ff';
      ctx.lineWidth = 1.3;
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  window.createRiftMap = (canvas, markerLayer, onCampClick) => {
    let mapKey = '';
    let drawingKey = '';
    let markers = new Map();
    return ({ camps, graph, stops, origin, gameTime, team, enabled, picking, pending }) => {
      const key = camps.map(camp => camp.id).join('|');
      if (mapKey !== key) {
        mapKey = key;
        markers = new Map(camps.map(camp => {
          const button = document.createElement('button');
          const icon = document.createElement('span');
          const label = document.createElement('span');
          button.type = 'button';
          button.className = 'map-camp';
          button.dataset.campId = camp.id;
          button.dataset.side = camp.side || 'neutral';
          button.dataset.kind = camp.kind;
          const position = project(camp);
          button.style.left = `${position.x / SIZE * 100}%`;
          button.style.top = `${position.y / SIZE * 100}%`;
          icon.className = 'camp-mark';
          icon.setAttribute('aria-hidden', 'true');
          label.className = 'camp-label';
          label.textContent = camp.shortLabel;
          button.append(icon, label);
          button.addEventListener('click', () => onCampClick(camp.id));
          return [camp.id, { button, icon }];
        }));
        markerLayer.replaceChildren(...Array.from(markers.values(), marker => marker.button));
      }

      const order = new Map(stops.map((stop, index) => [stop.campId, index + 1]));
      const originCamp = graph.find(point => point.id === origin);
      for (const camp of camps) {
        const { button, icon } = markers.get(camp.id);
        const active = camp.status === 'alive' && camp.availableAt <= gameTime && camp.initialSpawnSeconds <= gameTime;
        const blocked = camp.status === 'respawning' || camp.status === 'cleared' || camp.initialSpawnSeconds > gameTime;
        const isOrigin = originCamp?.x === camp.x && originCamp?.y === camp.y;
        const side = camp.side ? (team ? (camp.side === team ? '아군 ' : '적군 ') : camp.side === 'ORDER' ? '파랑 ' : '빨강 ') : '';
        const name = side + camp.label;
        const status = active ? '켜짐' : camp.status === 'cleared' ? '처치 완료' : blocked ? '생성 대기' : '꺼짐';
        const step = order.get(camp.id);
        button.classList.toggle('on-route', Boolean(step));
        button.classList.toggle('is-origin', isOrigin);
        button.classList.toggle('is-blocked', blocked);
        button.disabled = !enabled || pending.has(camp.id) || (!picking && blocked);
        button.setAttribute('aria-pressed', String(picking ? isOrigin : active));
        button.title = `${name} · ${status}${isOrigin ? ' · 출발 위치' : ''}${step ? ` · ${step}번째 방문` : ''}`;
        button.setAttribute('aria-label', picking ? `${name}에서 출발` : button.title);
        icon.textContent = step ?? '';
      }
      const nextDrawing = JSON.stringify([graph, origin, team, stops.map(stop => stop.path)]);
      if (nextDrawing !== drawingKey) {
        drawingKey = nextDrawing;
        draw(canvas, graph, stops, origin, team);
      }
    };
  };
})();
