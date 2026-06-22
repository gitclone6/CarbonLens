'use strict';

/* ==========================================================================
   LAYOUT ENGINE
   --------------------------------------------------------------------------
   Pure function: (tree, expandedRoomIds) -> { nodes, edges, bounds }
   No DOM reads. Company sits at column 0, rooms at column 1, machines for
   any *expanded* room at column 2. Rooms stack top to bottom; a room's
   block grows tall enough to fit its machine list when expanded, and
   everything below it shifts down/up smoothly when that happens.
   ========================================================================== */

const Layout = (() => {
  const COMPANY_W = 292, COMPANY_H = 140;
  const ROOM_W = 226, ROOM_H = 158;
  const MACHINE_W = 196, MACHINE_H = 138;
  const COL_GAP = 132;
  const ROW_GAP = 26;

  const ROOM_X = COMPANY_W + COL_GAP;
  const MACHINE_X = ROOM_X + ROOM_W + COL_GAP;

  function build(tree, expandedRoomIds) {
    const nodes = {};
    const edges = [];

    let cursorY = 0;
    const blocks = tree.rooms.map(room => {
      const expanded = expandedRoomIds.has(room.id) && room.machines.length > 0;
      const machinesH = expanded
        ? room.machines.length * (MACHINE_H + ROW_GAP) - ROW_GAP
        : 0;
      const blockH = Math.max(ROOM_H, machinesH);
      return { room, expanded, blockH };
    });

    const totalH = blocks.reduce((s, b) => s + b.blockH, 0) + ROW_GAP * Math.max(0, blocks.length - 1);

    blocks.forEach(({ room, expanded, blockH }) => {
      const roomY = cursorY + blockH / 2 - ROOM_H / 2;
      nodes[room.id] = {
        id: room.id, type: 'room', x: ROOM_X, y: roomY, w: ROOM_W, h: ROOM_H,
        data: room, expanded,
      };
      edges.push({ id: 'e:company:' + room.id, from: 'company', to: room.id });

      if (expanded) {
        const blockTop = cursorY + blockH / 2 - machinesHeight(room.machines.length) / 2;
        let my = blockTop;
        room.machines.forEach(m => {
          nodes[m.id] = {
            id: m.id, type: 'machine', x: MACHINE_X, y: my, w: MACHINE_W, h: MACHINE_H,
            data: m,
          };
          edges.push({ id: 'e:' + room.id + ':' + m.id, from: room.id, to: m.id });
          my += MACHINE_H + ROW_GAP;
        });
      }

      cursorY += blockH + ROW_GAP;
    });

    nodes.company = {
      id: 'company', type: 'company',
      x: 0, y: totalH / 2 - COMPANY_H / 2, w: COMPANY_W, h: COMPANY_H,
      data: tree.company,
    };

    const bounds = computeBounds(nodes);
    return { nodes, edges, bounds };
  }

  function machinesHeight(count) {
    return count * (MACHINE_H + ROW_GAP) - ROW_GAP;
  }

  function computeBounds(nodes) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    Object.values(nodes).forEach(n => {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    });
    if (!isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  return {
    build, computeBounds,
    COMPANY_W, COMPANY_H, ROOM_W, ROOM_H, MACHINE_W, MACHINE_H, COL_GAP, ROW_GAP,
    ROOM_X, MACHINE_X,
  };
})();
