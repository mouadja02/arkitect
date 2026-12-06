// A page whose spec places nothing was drawn as a pile at column 0, row 0, and
// which cell a node sits in was the one piece of geometry still typed by the
// model. Both builders hand such a page here (#495). A single grid field on a
// node or boundary leaves the whole page as written, missing ones 0 (#115).
//
// Each level, the page or one boundary, is laid out on its own, a boundary
// standing as one block among its siblings, so two connected ones sit side by
// side instead of sharing columns. Columns follow the edges: sources at 0, every
// other item one past its furthest predecessor, an edge that closes a cycle
// ignored in spec order. A boundary keeps its cells to itself, since a node set
// between two members is drawn inside it (#378). What no edge touches goes below
// the flow, wrapped into a block.

const GRID = ['col', 'row', 'cols', 'rows'];
// The room a boundary takes above and below what it holds, in rows: its name
// and padding, so two stacked ones do not run into each other.
const HEAD = 0.35;
const FOOT = 0.15;
// And at each side, in columns: the gap between two columns holds one or two
// paddings a side, not three, and a name wider than its contents widens past it.
const SIDE = 0.15;
const NAME_COLUMN = 28; // characters of a boundary name to a column
const SLACK = 1e-9;

const ungridded = (item) => GRID.every((key) => item[key] === undefined || item[key] === null);

// null when the page is the spec's to lay out. Otherwise { page, grid }: the
// page with its places filled in, and each placed id as "col,row".
export function autoPlace(page) {
  const nodes = page.nodes ?? [];
  const boundaries = page.boundaries ?? [];
  if (nodes.length < 2 || !nodes.every(ungridded) || !boundaries.every(ungridded)) return null;

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const boundaryById = new Map(boundaries.map((b) => [b.id, b]));
  const ownerOf = (item) => boundaryById.get(item.parent) ?? null;
  const childrenOf = (owner) => [...nodes, ...boundaries].filter((item) => ownerOf(item) === owner);
  // An item, then every boundary it is inside.
  const chainOf = (item) => {
    const chain = [];
    for (let at = item; at && !chain.includes(at); at = ownerOf(at)) chain.push(at);
    return chain;
  };

  // An edge orders the two siblings that hold its ends, on the one level where
  // they differ. One from a boundary to something inside it orders nothing.
  const links = new Map();
  const touched = new Set();
  const within = (item) => [item, ...(boundaryById.get(item.id) === item ? childrenOf(item).flatMap(within) : [])];
  for (const edge of page.edges ?? []) {
    const a = nodeById.get(edge.from) ?? boundaryById.get(edge.from);
    const b = nodeById.get(edge.to) ?? boundaryById.get(edge.to);
    if (!a || !b) continue;
    for (const item of [...within(a), ...within(b), ...chainOf(a), ...chainOf(b)]) touched.add(item);
    const up = chainOf(b);
    for (const from of chainOf(a)) {
      const to = up.find((y) => ownerOf(y) === ownerOf(from));
      if (!to) continue;
      if (to !== from) {
        if (!links.has(ownerOf(from))) links.set(ownerOf(from), []);
        links.get(ownerOf(from)).push({ from, to, a, b });
      }
      break;
    }
  }

  // How many boundaries deep this one goes, itself included.
  const depthOf = (boundary) => 1 + Math.max(0, ...childrenOf(boundary).filter((c) => boundaryById.get(c.id) === c).map(depthOf));

  // One boundary's contents, or the page's: { cells: [{ item, col, row }],
  // width, height }, cells counted from the block's own corner.
  const blockOf = (owner) => {
    const items = childrenOf(owner).map((item) => {
      const inner = boundaryById.get(item.id) === item ? blockOf(item) : null;
      // A node, and a boundary that holds nothing, take a cell of their own.
      if (!inner?.cells.length) return { cells: [{ item, col: 0, row: 0 }], width: 1, height: 1, item, col: 0 };
      const named = Math.max(...String(item.label ?? '').split('\n').map((line) => line.length)) / NAME_COLUMN;
      const side = Math.max(depthOf(item) > 2 ? SIDE : 0, (named - inner.width) / 2);
      return {
        cells: inner.cells.map((c) => ({ ...c, col: c.col + side, row: c.row + HEAD })),
        width: inner.width + 2 * side, height: inner.height + HEAD + FOOT, item, col: 0,
      };
    });
    const of = new Map(items.map((i) => [i.item, i]));

    const next = new Map(items.map((i) => [i, new Set()]));
    const waiting = new Map(items.map((i) => [i, 0]));
    const reaches = (start, goal) => {
      const stack = [start];
      const seen = new Set();
      while (stack.length) {
        const at = stack.pop();
        if (at === goal) return true;
        if (seen.has(at)) continue;
        seen.add(at);
        stack.push(...next.get(at));
      }
      return false;
    };
    const kept = [];
    for (const link of links.get(owner) ?? []) {
      const from = of.get(link.from);
      const to = of.get(link.to);
      if (!next.get(from).has(to)) {
        if (reaches(to, from)) continue;
        next.get(from).add(to);
        waiting.set(to, waiting.get(to) + 1);
      }
      kept.push({ ...link, from, to });
    }
    const ready = items.filter((i) => !waiting.get(i));
    for (let at = 0; at < ready.length; at += 1) {
      for (const to of next.get(ready[at])) {
        to.col = Math.max(to.col, ready[at].col + ready[at].width);
        waiting.set(to, waiting.get(to) - 1);
        if (!waiting.get(to)) ready.push(to);
      }
    }

    const taken = [];
    const free = (col, width, y, height) => taken.every((t) => col + width <= t.col + SLACK || col >= t.col + t.width - SLACK
      || y + height <= t.y + SLACK || y >= t.y + t.height - SLACK);
    // The row asked for, then the bottom of each thing placed below it.
    const rowsFrom = (from) => [from, ...taken.map((t) => t.y + t.height).filter((y) => y > from)].sort((a, b) => a - b);
    const cells = [];
    const put = (item, col, y) => {
      item.y = y;
      taken.push({ col, width: item.width, y, height: item.height });
      for (const c of item.cells) cells.push({ item: c.item, col: c.col + col, row: c.row + y });
    };
    // How far below an item's top the end of an edge sits.
    const dropOf = (item, end) => item.cells.find((c) => c.item === end)?.row ?? 0;

    const flow = items.filter((i) => touched.has(i.item)).sort((a, b) => a.col - b.col);
    for (const item of flow) {
      // Level with a predecessor already placed, the middle one of several, so
      // a chain runs straight; else the first free row.
      const wanted = kept.filter((l) => l.to === item && l.from.y !== undefined)
        .map((l) => l.from.y + dropOf(l.from, l.a) - dropOf(item, l.b)).sort((a, b) => a - b);
      const from = wanted.length ? wanted[Math.floor((wanted.length - 1) / 2)] : 0;
      put(item, item.col, rowsFrom(from).find((y) => free(item.col, item.width, y, item.height)));
    }

    const loose = items.filter((i) => !touched.has(i.item));
    if (loose.length) {
      const wide = Math.max(Math.ceil(Math.sqrt(loose.length)), ...flow.map((i) => i.col + i.width), ...loose.map((i) => i.width));
      const start = Math.max(0, ...taken.map((t) => t.y + t.height));
      for (const item of loose) {
        const columns = Array.from({ length: wide - item.width + 1 }, (_, i) => i);
        for (const y of rowsFrom(start)) {
          const col = columns.find((c) => free(c, item.width, y, item.height));
          if (col === undefined) continue;
          put(item, col, y);
          break;
        }
      }
    }

    if (!taken.length) return { cells, width: 0, height: 0 };
    const top = Math.min(...taken.map((t) => t.y));
    return {
      cells: cells.map((c) => ({ ...c, row: c.row - top })),
      width: Math.max(...taken.map((t) => t.col + t.width)),
      height: Math.max(...taken.map((t) => t.y + t.height)) - top,
    };
  };

  const { cells } = blockOf(null);
  // The first node column and row are 0.
  const drawn = cells.filter((c) => nodeById.get(c.item.id) === c.item);
  const left = Math.min(...drawn.map((c) => c.col));
  const top = Math.min(...drawn.map((c) => c.row));
  const round = (n) => Math.round(n * 100) / 100;
  const at = new Map(cells.map((c) => [c.item, { col: round(c.col - left), row: round(c.row - top) }]));
  const place = (item) => (at.has(item) ? { ...item, ...at.get(item) } : item);
  return {
    page: { ...page, nodes: nodes.map(place), ...(page.boundaries ? { boundaries: boundaries.map(place) } : {}) },
    grid: Object.fromEntries([...nodes, ...boundaries].filter((i) => at.has(i)).map((i) => [i.id, `${at.get(i).col},${at.get(i).row}`])),
  };
}
