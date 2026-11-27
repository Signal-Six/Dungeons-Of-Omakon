// Dungeon.js — floor generation and first-person vista computation for
// Dungeons of Omakon. Pure logic, no QML/Qt imports; the module.exports
// guard at the bottom lets shell tests exercise it under Node, matching the
// EmojiSearch.js pattern from the first-party emojis plugin.
//
// Layout contract:
//   - A floor is ROWS x COLS = 6 x 7 nodes (42 max).
//   - Node[r][c] = { n,e,s,w: bool wall, feature: "none"|"up"|"down" }
//   - Player pos = { row, col, facing } with facing 0=N 1=E 2=S 3=W.
//   - vista() returns logical lookahead slices; renderView() returns the
//     depth-tested wall columns and matching camera used by the QML renderer.

var ROWS = 6
var COLS = 7

var DR = [-1, 0, 1, 0] // N E S W
var DC = [0, 1, 0, -1]

// Small seedable PRNG (mulberry32) so floors are reproducible/debuggable.
function rngFromSeed(seed) {
  var a = seed >>> 0
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    var t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function shuffle(arr, rand) {
  for (var i = arr.length - 1; i > 0; i--) {
    var j = Math.floor(rand() * (i + 1))
    var t = arr[i]; arr[i] = arr[j]; arr[j] = t
  }
  return arr
}

// Recursive-backtracker carve over the full 6x7 grid: every node is open,
// maze is perfect (connected, single path between any two nodes).
function generate(seed) {
  var rand = rngFromSeed(seed)
  var nodes = []
  for (var r = 0; r < ROWS; r++) {
    var row = []
    for (var c = 0; c < COLS; c++)
      row.push({ n: true, e: true, s: true, w: true, feature: "none" })
    nodes.push(row)
  }

  var visited = []
  for (r = 0; r < ROWS; r++) visited.push(new Array(COLS).fill(false))

  var stack = [{ r: Math.floor(rand() * ROWS), c: Math.floor(rand() * COLS) }]
  visited[stack[0].r][stack[0].c] = true

  while (stack.length > 0) {
    var cur = stack[stack.length - 1]
    var dirs = shuffle([0, 1, 2, 3].slice(), rand)
    var carved = false
    for (var i = 0; i < 4; i++) {
      var d = dirs[i]
      var nr = cur.r + DR[d], nc = cur.c + DC[d]
      if (nr < 0 || nr >= ROWS || nc < 0 || nc >= COLS) continue
      if (visited[nr][nc]) continue
      // Knock the wall between cur and the neighbor (both sides).
      var a = nodes[cur.r][cur.c], b = nodes[nr][nc]
      if (d === 0) { a.n = false; b.s = false }
      if (d === 1) { a.e = false; b.w = false }
      if (d === 2) { a.s = false; b.n = false }
      if (d === 3) { a.w = false; b.e = false }
      visited[nr][nc] = true
      stack.push({ r: nr, c: nc })
      carved = true
      break
    }
    if (!carved) stack.pop()
  }

  // Entrance: a fixed corner for now (Phase 4+ may randomize edges).
  var start = { r: ROWS - 1, c: 0 }
  nodes[start.r][start.c].feature = "up"

  // BFS from the entrance; the farthest cell becomes the downstairs.
  var dist = []
  for (r = 0; r < ROWS; r++) dist.push(new Array(COLS).fill(-1))
  dist[start.r][start.c] = 0
  var queue = [start]
  while (queue.length > 0) {
    var q = queue.shift()
    var node = nodes[q.r][q.c]
    var open = [node.n, node.e, node.s, node.w]
    for (var d2 = 0; d2 < 4; d2++) {
      if (open[d2]) continue
      var rr = q.r + DR[d2], cc = q.c + DC[d2]
      if (rr < 0 || rr >= ROWS || cc < 0 || cc >= COLS) continue
      if (dist[rr][cc] !== -1) continue
      dist[rr][cc] = dist[q.r][q.c] + 1
      queue.push({ r: rr, c: cc })
    }
  }
  var best = start, bestD = 0
  for (r = 0; r < ROWS; r++)
    for (c = 0; c < COLS; c++)
      if (dist[r][c] > bestD) { bestD = dist[r][c]; best = { r: r, c: c } }
  nodes[best.r][best.c].feature = "down"

  return {
    seed: seed,
    rows: ROWS,
    cols: COLS,
    nodes: nodes,
    start: { row: start.r, col: start.c, facing: 0 }
  }
}

// Wall flag for the node at (r,c) in direction d; out-of-bounds = wall.
function hasWall(floor, r, c, d) {
  if (r < 0 || r >= ROWS || c < 0 || c >= COLS) return true
  var n = floor.nodes[r][c]
  return d === 0 ? n.n : d === 1 ? n.e : d === 2 ? n.s : n.w
}

// Compute the first-person view from pos within floor: VISTA_DEPTH cells
// ahead (index 0 = one step ahead). Each entry carries the middle-cell
// flags plus the off-axis side cells' end-wall and inner-partition flags
// (sorcery-style 3-column tile view):
//   left, right  — middle cell's side edges
//   end          — middle cell's far edge
//   sideL.side   — left cell's edge toward the middle (partition)
//   sideL.end    — left cell's far edge (legacy, == endDist === 1)
//   sideL.far    — left cell's outer side edge (hardly needed ahead)
//   sideL.endDist — how many cells of the side passage are visible:
//                   1 = dead-end alcove (back wall at band d+1), 2..4 =
//                   hallway continues (end wall at band d+endDist),
//                   0 = still open past the 4th band (render the dark
//                   continuation). A grid edge reads as a wall, so a
//                   passage reaching the floor boundary ends there.
//   sideL.terminus — feature of the last visible cell in the passage
//                   (so a staircase where the hallway ends is visible
//                   through the opening).
//   (same for sideR)
var VISTA_DEPTH = 4
// Trace a side passage one cell off-axis (r,c) in the facing direction.
// k counts from the side cell itself: k=0 is its own far wall.
function traceSidePassage(floor, r, c, facing) {
  var d = facing
  var lastFeat = floor.nodes[r][c].feature
  for (var k = 0; k < VISTA_DEPTH; k++) {
    var rr = r + DR[d] * k, cc = c + DC[d] * k
    var inB = rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS
    if (!inB) {
      // Grid edge: the floor plan ends; treat the boundary as a wall.
      // Last visible cell is the previous one (defensive — generated
      // floors always close edge walls before this is reachable).
      return { endDist: k, terminus: lastFeat }
    }
    var node = floor.nodes[rr][cc]
    if (node[["n", "e", "s", "w"][d]])
      return { endDist: k + 1, terminus: node.feature }
    lastFeat = node.feature
  }
  return { endDist: 0, terminus: "none" }
}
function vista(floor, pos) {
  var out = []
  var row = pos.row, col = pos.col
  var aheadBlocked = false
  for (var depth = 1; depth <= VISTA_DEPTH; depth++) {
    if (aheadBlocked) {
      out.push({ left: true, right: true, end: true, feature: "none",
                 sideL: null, sideR: null, visible: false })
      continue
    }
    var nr = row + DR[pos.facing] * depth
    var nc = col + DC[pos.facing] * depth
    var leftD = (pos.facing + 3) % 4
    var rightD = (pos.facing + 1) % 4

    var inMaze = nr >= 0 && nr < ROWS && nc >= 0 && nc < COLS
    var slice = {
      left: hasWall(floor, nr, nc, leftD),
      right: hasWall(floor, nr, nc, rightD),
      end: hasWall(floor, nr, nc, pos.facing),
      feature: inMaze ? floor.nodes[nr][nc].feature : "none",
      visible: true,
      sideL: null,
      sideR: null
    }
    // Side cells at this depth (off-axis). Only filled when the middle
    // cell's side is open; the recess walls come from these.
    if (inMaze && !slice.left) {
      var lr = nr + DR[leftD], lc = nc + DC[leftD]
      var tr = traceSidePassage(floor, lr, lc, pos.facing)
      slice.sideL = {
        side: hasWall(floor, lr, lc, rightD),   // partition back to middle
        end: tr.endDist === 1,                  // dead-end alcove back wall
        far: hasWall(floor, lr, lc, leftD),     // side cell's own outer wall
        endDist: tr.endDist, terminus: tr.terminus
      }
    }
    if (inMaze && !slice.right) {
      var rr = nr + DR[rightD], rc = nc + DC[rightD]
      var tr2 = traceSidePassage(floor, rr, rc, pos.facing)
      slice.sideR = {
        side: hasWall(floor, rr, rc, leftD),
        end: tr2.endDist === 1,
        far: hasWall(floor, rr, rc, rightD),
        endDist: tr2.endDist, terminus: tr2.terminus
      }
    }
    out.push(slice)
    if (slice.end) aheadBlocked = true
    else { row = nr; col = nc }
  }
  return out
}

// ---------------------------------------------------------------------------
// First-person spatial model
// ---------------------------------------------------------------------------
// The old cell-band painter drew every opening on a side onto the same stack
// of trapezoids. A near opening could therefore paint over a branch farther
// ahead, and a lateral hallway had no geometrically correct back wall. This
// grid-edge raycaster keeps the existing node/wall contract but gives the QML
// canvas a depth-tested wall hit for every screen column instead.
//
// The camera sits 0.45 cell behind the player's center. Besides matching the
// old renderer's roomier framing, that puts the current cell's side edges in
// an 80-degree FOV, so IMMEDIATE side openings have enough screen space.
var RAYCAST_FOV = 80 * Math.PI / 180
var RAYCAST_CAMERA_BACK = 0.45
var RAYCAST_PROJECTION = 1.2

function renderView(floor, pos, columnCount) {
  var count = Math.max(3, Math.min(640, Math.floor(columnCount || 240)))
  var facing = pos.facing
  var rightD = (facing + 1) % 4
  var cameraRow = pos.row + 0.5 - DR[facing] * RAYCAST_CAMERA_BACK
  var cameraCol = pos.col + 0.5 - DC[facing] * RAYCAST_CAMERA_BACK
  var plane = Math.tan(RAYCAST_FOV / 2)
  var columns = []

  for (var i = 0; i < count; i++) {
    // Sample pixel centers, not the extreme edges of the FOV.
    var cameraX = 2 * (i + 0.5) / count - 1
    var rayX = DC[facing] + DC[rightD] * plane * cameraX
    var rayY = DR[facing] + DR[rightD] * plane * cameraX
    var r = pos.row, c = pos.col
    var stepC = rayX < 0 ? -1 : 1
    var stepR = rayY < 0 ? -1 : 1
    var deltaC = rayX === 0 ? Infinity : Math.abs(1 / rayX)
    var deltaR = rayY === 0 ? Infinity : Math.abs(1 / rayY)
    var nextC = rayX < 0 ? (cameraCol - c) * deltaC
                         : (c + 1 - cameraCol) * deltaC
    var nextR = rayY < 0 ? (cameraRow - r) * deltaR
                         : (r + 1 - cameraRow) * deltaR
    var hit = null

    // DDA over CELL EDGES rather than solid blocks: every maze node is floor,
    // and its n/e/s/w flags decide whether the ray may enter the next node.
    // nextC/nextR are ray parameters along the unnormalised direction. Since
    // the forward component is always one, the hit parameter is already the
    // perpendicular camera distance — no fisheye correction is necessary.
    for (var steps = 0; steps < 64 && !hit; steps++) {
      var crossC = nextC < nextR
      var d = crossC ? (stepC > 0 ? 1 : 3) : (stepR > 0 ? 2 : 0)
      var distance = crossC ? nextC : nextR
      var nr = r + (crossC ? 0 : stepR)
      var nc = c + (crossC ? stepC : 0)
      var outside = nr < 0 || nr >= ROWS || nc < 0 || nc >= COLS
      if (hasWall(floor, r, c, d) || outside) {
        var along = crossC ? cameraRow + distance * rayY
                           : cameraCol + distance * rayX
        var offset = along - Math.floor(along)
        // Guard only floating-point fuzz at a corner; preserve real offsets.
        if (offset < 0) offset = 0
        if (offset > 1) offset = 1
        hit = {
          distance: distance,
          row: r, col: c, dir: d,
          side: crossC ? 1 : 0, // 1 = E/W face, 0 = N/S face
          wallOffset: offset
        }
      } else if (crossC) {
        c = nc
        nextC += deltaC
      } else {
        r = nr
        nextR += deltaR
      }
    }

    // Generated floors are closed at their boundary, so this is defensive
    // only. Keeping a finite far hit is safer than painting an undefined band.
    if (!hit) hit = { distance: ROWS + COLS, row: -1, col: -1,
                      dir: facing, side: 0, wallOffset: 0 }
    columns.push(hit)
  }
  return {
    columns: columns,
    projection: RAYCAST_PROJECTION,
    // Matching left/right rays let the canvas floor-cast with exactly the
    // same perspective as the walls; no second camera model to drift apart.
    camera: {
      row: cameraRow, col: cameraCol,
      leftRow: DR[facing] - DR[rightD] * plane,
      leftCol: DC[facing] - DC[rightD] * plane,
      rightRow: DR[facing] + DR[rightD] * plane,
      rightCol: DC[facing] + DC[rightD] * plane
    }
  }
}

// Attempt to step in `dir` (0 forward, 1 right, 2 back, 3 left) relative to
// facing. Returns new pos (unchanged coordinates when walled).
function move(floor, pos, dir) {
  var d = (pos.facing + dir + 4) % 4
  if (hasWall(floor, pos.row, pos.col, d)) return pos
  return {
    row: pos.row + DR[d],
    col: pos.col + DC[d],
    facing: pos.facing
  }
}

function turn(pos, dir) { // -1 left, +1 right
  return { row: pos.row, col: pos.col, facing: (pos.facing + dir + 4) % 4 }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    ROWS: ROWS, COLS: COLS, DR: DR, DC: DC,
    rngFromSeed: rngFromSeed, generate: generate, VISTA_DEPTH: VISTA_DEPTH,
    hasWall: hasWall, vista: vista, traceSidePassage: traceSidePassage,
    renderView: renderView, move: move, turn: turn
  }
}
