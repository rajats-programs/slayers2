import React, { useEffect, useMemo, useState } from "react";

const STORAGE_KEY = "marketmind-session-v1";
const INITIAL_PRICE = 100;

const STRATEGIES = ["Tight", "Normal", "Wide"];
const TRADER_MODES = ["Aggressive", "Moderate", "Conservative"];

const money = (n) =>
  "$" + Number(n || 0).toFixed(2);

const signed = (n) =>
  `${n >= 0 ? "+" : ""}${money(n)}`;

function createInitialState() {
  return {
    config: {
      initialPrice: 100,
      volatility: 0.5,
      rounds: 40,
    },
    price: INITIAL_PRICE,
    bids: [],
    asks: [],
    trades: [],
    history: [],
    agents: {
      maker: { pnl: 0, inventory: 0, orders: 0 },
      executor: { pnl: 0, inventory: 0, orders: 0, cost: 0, filled: 0 },
      informed: { pnl: 0, inventory: 0, orders: 0 },
    },
    imbalance: 0,
    toxicity: 0,
    round: 0,
    completed: false,
    logs: [],
    equilibrium: null,
  };
}

function addLog(logs, message) {
  return [
    {
      id: `${Date.now()}-${Math.random()}`,
      message,
    },
    ...logs,
  ].slice(0, 12);
}

function sortBook(book) {
  return {
    bids: [...book.bids].sort((a, b) => b.price - a.price),
    asks: [...book.asks].sort((a, b) => a.price - b.price),
  };
}

function getBestPrice(book) {
  return {
    bid: book.bids[0]?.price ?? null,
    ask: book.asks[0]?.price ?? null,
  };
}

function getMidPrice(book, fallback) {
  const { bid, ask } = getBestPrice(book);
  if (bid !== null && ask !== null) return (bid + ask) / 2;
  return fallback;
}

// Simple price-time priority matching engine.
function submitOrder(book, order) {
  const next = {
    bids: [...book.bids],
    asks: [...book.asks],
    trades: [...book.trades],
    price: book.price,
  };

  let remaining = order.quantity;
  const opposite = order.side === "buy" ? next.asks : next.bids;

  opposite.sort((a, b) =>
    order.side === "buy"
      ? a.price - b.price
      : b.price - a.price
  );

  while (remaining > 0 && opposite.length > 0) {
    const resting = opposite[0];

    const crosses =
      order.side === "buy"
        ? order.price >= resting.price
        : order.price <= resting.price;

    if (!crosses) break;

    const executed = Math.min(remaining, resting.quantity);
    const tradePrice = resting.price;

    next.trades.unshift({
      id: `${Date.now()}-${Math.random()}`,
      price: tradePrice,
      quantity: executed,
      side: order.side,
      buyer: order.side === "buy" ? order.agent : resting.agent,
      seller: order.side === "sell" ? order.agent : resting.agent,
    });

    remaining -= executed;
    resting.quantity -= executed;

    if (resting.quantity <= 0) opposite.shift();

    next.price = tradePrice;
  }

  if (remaining > 0 && order.type !== "market") {
    const sameSide = order.side === "buy" ? next.bids : next.asks;

    sameSide.push({
      id: `${Date.now()}-${Math.random()}`,
      price: order.price,
      quantity: remaining,
      agent: order.agent,
    });
  }

  next.trades = next.trades.slice(0, 15);

  return sortBook(next);
}

function seedBook(price) {
  const bids = [];
  const asks = [];

  for (let i = 1; i <= 5; i++) {
    bids.push({
      id: `seed-b-${i}`,
      price: Number((price - i * 0.1).toFixed(2)),
      quantity: 10 + i * 3,
      agent: "Liquidity Pool",
    });

    asks.push({
      id: `seed-a-${i}`,
      price: Number((price + i * 0.1).toFixed(2)),
      quantity: 10 + i * 3,
      agent: "Liquidity Pool",
    });
  }

  return { bids, asks, trades: [], price };
}

function buildPayoffMatrix(volatility, toxicity) {
  const makerSpread = [0.15, 0.3, 0.5];
  const traderIntensity = [1.4, 1, 0.6];

  return makerSpread.map((spread, row) =>
    traderIntensity.map((intensity, col) => {
      const adverseRisk = toxicity * intensity * 2.2;
      const inventoryRisk = volatility * intensity * 0.6;

      const makerPayoff = Number(
        (spread * 10 - adverseRisk - inventoryRisk).toFixed(2)
      );

      const informedPayoff = Number(
        (
          intensity * (1.5 + toxicity * 1.8) -
          spread * 4 -
          volatility * 0.3
        ).toFixed(2)
      );

      return {
        maker: makerPayoff,
        trader: informedPayoff,
      };
    })
  );
}

// Finds pure-strategy Nash equilibria using mutual best responses.
function solveNash(matrix) {
  const rows = matrix.length;
  const cols = matrix[0].length;
  const equilibria = [];

  const makerBestRows = Array.from({ length: cols }, (_, col) => {
    const max = Math.max(...matrix.map((row) => row[col].maker));

    return matrix
      .map((row, index) => (row[col].maker === max ? index : -1))
      .filter((index) => index >= 0);
  });

  const traderBestCols = Array.from({ length: rows }, (_, row) => {
    const max = Math.max(...matrix[row].map((cell) => cell.trader));

    return matrix[row]
      .map((cell, index) => (cell.trader === max ? index : -1))
      .filter((index) => index >= 0);
  });

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (
        makerBestRows[col].includes(row) &&
        traderBestCols[row].includes(col)
      ) {
        equilibria.push({
          row,
          col,
          maker: matrix[row][col].maker,
          trader: matrix[row][col].trader,
        });
      }
    }
  }

  return {
    equilibria,
    makerBestRows,
    traderBestCols,
  };
}

function runSimulation(config) {
  const volatility = Number(config.volatility);
  const rounds = Number(config.rounds);

  let book = seedBook(Number(config.initialPrice));

  let price = Number(config.initialPrice);
  let makerInventory = 0;
  let executorInventory = 0;
  let informedInventory = 0;

  let makerCash = 0;
  let executorCash = 0;
  let informedCash = 0;

  let executorCost = 0;
  let executorFilled = 0;

  let makerOrders = 0;
  let executorOrders = 0;
  let informedOrders = 0;

  let buyVolume = 0;
  let sellVolume = 0;

  let toxicity = 0;
  let logs = [];

  const history = [];

  for (let round = 1; round <= rounds; round++) {
    const signal =
      Math.sin(round * 1.7) * volatility +
      (Math.random() - 0.5) * volatility * 0.8;

    const imbalance =
      Math.max(-1, Math.min(1, (buyVolume - sellVolume) / Math.max(1, buyVolume + sellVolume)));

    // Adaptive market maker:
    // widens spread when toxicity or inventory risk rises.
    const inventoryPressure = makerInventory / 20;

    const spread =
      0.15 +
      Math.abs(inventoryPressure) * 0.08 +
      toxicity * 0.12 +
      volatility * 0.04;

    const quoteCenter =
      price - inventoryPressure * 0.12;

    const bidPrice = Number((quoteCenter - spread / 2).toFixed(2));
    const askPrice = Number((quoteCenter + spread / 2).toFixed(2));

    // Refresh the market maker's own displayed quotes.
    book.bids = book.bids.filter((o) => o.agent !== "Market Maker");
    book.asks = book.asks.filter((o) => o.agent !== "Market Maker");

    book = sortBook(book);

    book = submitOrder(book, {
      side: "buy",
      price: bidPrice,
      quantity: 8,
      agent: "Market Maker",
    });

    book = submitOrder(book, {
      side: "sell",
      price: askPrice,
      quantity: 8,
      agent: "Market Maker",
    });

    makerOrders += 2;

    // Institutional executor splits a larger order into small pieces.
    const executorSide = round % 2 === 0 ? "buy" : "sell";
    const executionQuantity = 2;

    const executionReference = price;
    const executionPrice =
      executorSide === "buy"
        ? Number((price + 1).toFixed(2))
        : Number((price - 1).toFixed(2));

    book = submitOrder(book, {
      side: executorSide,
      price: executionPrice,
      quantity: executionQuantity,
      type: "market",
      agent: "Institutional Executor",
    });

    executorOrders++;
    executorFilled += executionQuantity;

    if (executorSide === "buy") {
      executorInventory += executionQuantity;
      executorCash -= executionQuantity * executionReference;
      buyVolume += executionQuantity;
      executorCost += Math.max(0, executionPrice - executionReference) * executionQuantity;
    } else {
      executorInventory -= executionQuantity;
      executorCash += executionQuantity * executionReference;
      sellVolume += executionQuantity;
      executorCost += Math.max(0, executionReference - executionPrice) * executionQuantity;
    }

    // Informed trader acts when the private signal is sufficiently strong.
    const informedThreshold = 0.12 + toxicity * 0.1;

    if (Math.abs(signal) > informedThreshold) {
      const informedSide = signal > 0 ? "buy" : "sell";
      const quantity = Math.abs(signal) > 0.35 ? 3 : 1;

      const informedPrice =
        informedSide === "buy"
          ? Number((price + 1.5).toFixed(2))
          : Number((price - 1.5).toFixed(2));

      book = submitOrder(book, {
        side: informedSide,
        price: informedPrice,
        quantity,
        type: "market",
        agent: "Informed Trader",
      });

      informedOrders++;

      if (informedSide === "buy") {
        informedInventory += quantity;
        informedCash -= quantity * price;
        buyVolume += quantity;
      } else {
        informedInventory -= quantity;
        informedCash += quantity * price;
        sellVolume += quantity;
      }
    }

    // Market maker inventory/cash updates based on the executed trades.
    const roundTrades = book.trades.slice(0, 3);

    for (const trade of roundTrades) {
      if (trade.buyer === "Market Maker") {
        makerInventory += trade.quantity;
        makerCash -= trade.price * trade.quantity;
      }

      if (trade.seller === "Market Maker") {
        makerInventory -= trade.quantity;
        makerCash += trade.price * trade.quantity;
      }
    }

    // Update price and market toxicity using the order flow.
    const priceChange =
      signal * 0.08 +
      imbalance * 0.025 +
      (Math.random() - 0.5) * volatility * 0.04;

    price = Math.max(1, Number((price + priceChange).toFixed(2)));

    toxicity = Math.max(
      0,
      Math.min(
        1,
        toxicity * 0.7 + Math.abs(signal) * 0.25 + Math.abs(imbalance) * 0.2
      )
    );

    book.price = price;

    history.push({
      round,
      price,
      makerPnl: makerCash + makerInventory * price,
      executorPnl: executorCash + executorInventory * price,
      informedPnl: informedCash + informedInventory * price,
      toxicity,
    });

    if (round === 1 || round % 10 === 0) {
      logs = addLog(
        logs,
        `Round ${round}: ${signal > 0 ? "Positive" : "Negative"} signal | ${executorSide.toUpperCase()} execution | Price ${money(price)}`
      );
    }
  }

  const makerPnl = makerCash + makerInventory * price;
  const executorPnl = executorCash + executorInventory * price;
  const informedPnl = informedCash + informedInventory * price;

  const finalImbalance =
    (buyVolume - sellVolume) / Math.max(1, buyVolume + sellVolume);

  const matrix = buildPayoffMatrix(volatility, toxicity);
  const nash = solveNash(matrix);

  logs = addLog(logs, "Simulation completed successfully.");
  logs = addLog(logs, "Nash equilibrium calculation completed.");

  return {
    config,
    price,
    bids: book.bids,
    asks: book.asks,
    trades: book.trades,
    history,
    agents: {
      maker: {
        pnl: makerPnl,
        inventory: makerInventory,
        orders: makerOrders,
      },
      executor: {
        pnl: executorPnl,
        inventory: executorInventory,
        orders: executorOrders,
        cost: executorCost,
        filled: executorFilled,
      },
      informed: {
        pnl: informedPnl,
        inventory: informedInventory,
        orders: informedOrders,
      },
    },
    imbalance: finalImbalance,
    toxicity,
    round: rounds,
    completed: true,
    logs,
    equilibrium: {
      matrix,
      ...nash,
    },
  };
}

function loadSavedState() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved ? JSON.parse(saved) : null;
  } catch {
    return null;
  }
}

function Metric({ label, value, detail, positive }) {
  return (
    <div className="metric-card">
      <span className="muted">{label}</span>
      <strong className={positive === undefined ? "" : positive ? "green" : "red"}>
        {value}
      </strong>
      {detail && <small>{detail}</small>}
    </div>
  );
}

function AgentCard({ name, role, pnl, inventory, orders, icon }) {
  return (
    <div className="agent-card">
      <div className="agent-top">
        <div className="agent-icon">{icon}</div>
        <div>
          <h3>{name}</h3>
          <p>{role}</p>
        </div>
      </div>

      <div className="agent-stats">
        <div>
          <span>P&L</span>
          <strong className={pnl >= 0 ? "green" : "red"}>
            {signed(pnl)}
          </strong>
        </div>
        <div>
          <span>Inventory</span>
          <strong>{inventory}</strong>
        </div>
        <div>
          <span>Orders</span>
          <strong>{orders}</strong>
        </div>
      </div>
    </div>
  );
}

function OrderBook({ bids, asks }) {
  const maxQuantity = Math.max(
    1,
    ...bids.map((o) => o.quantity),
    ...asks.map((o) => o.quantity)
  );

  return (
    <div className="panel">
      <div className="panel-heading">
        <div>
          <h2>Limit Order Book</h2>
          <p>Live simulated market depth</p>
        </div>
        <span className="live-pill">● SIMULATED</span>
      </div>

      <div className="book-table">
        <div className="book-header">
          <span>PRICE</span>
          <span>QUANTITY</span>
          <span>DEPTH</span>
        </div>

        <div className="book-side-label ask-label">ASK ORDERS</div>

        {[...asks].slice(0, 6).reverse().map((order, i) => (
          <div className="book-row ask-row" key={order.id || i}>
            <strong className="red">{money(order.price)}</strong>
            <span>{order.quantity}</span>
            <div className="depth-track">
              <div
                className="depth-fill ask-fill"
                style={{ width: `${(order.quantity / maxQuantity) * 100}%` }}
              />
            </div>
          </div>
        ))}

        <div className="spread-line">
          <span>ORDER BOOK SPREAD</span>
          <strong>
            {asks.length && bids.length
              ? money(asks[0].price - bids[0].price)
              : "—"}
          </strong>
        </div>

        <div className="book-side-label bid-label">BID ORDERS</div>

        {bids.slice(0, 6).map((order, i) => (
          <div className="book-row bid-row" key={order.id || i}>
            <strong className="green">{money(order.price)}</strong>
            <span>{order.quantity}</span>
            <div className="depth-track">
              <div
                className="depth-fill bid-fill"
                style={{ width: `${(order.quantity / maxQuantity) * 100}%` }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function PriceChart({ history }) {
  if (!history.length) {
    return (
      <div className="chart-empty">
        Run a simulation to generate market price history.
      </div>
    );
  }

  const values = history.map((item) => item.price);
  const min = Math.min(...values) - 0.1;
  const max = Math.max(...values) + 0.1;
  const range = Math.max(0.01, max - min);

  const points = values
    .map((value, index) => {
      const x = (index / Math.max(1, values.length - 1)) * 600;
      const y = 160 - ((value - min) / range) * 130;
      return `${x},${y}`;
    })
    .join(" ");

  return (
    <div className="chart-wrap">
      <svg viewBox="0 0 600 180" preserveAspectRatio="none">
        {[35, 75, 115, 155].map((y) => (
          <line
            key={y}
            x1="0"
            x2="600"
            y1={y}
            y2={y}
            stroke="#243149"
            strokeDasharray="4 5"
          />
        ))}
        <polyline
          points={points}
          fill="none"
          stroke="#5c9cff"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <div className="chart-labels">
        <span>Round 1</span>
        <span>Round {history.length}</span>
      </div>
    </div>
  );
}

function NashPanel({ equilibrium }) {
  if (!equilibrium) {
    return (
      <div className="empty-state">
        <h3>Equilibrium not calculated</h3>
        <p>Run the simulation to generate the strategic payoff matrix.</p>
      </div>
    );
  }

  const { matrix, equilibria, makerBestRows, traderBestCols } = equilibrium;

  return (
    <div className="panel">
      <div className="panel-heading">
        <div>
          <h2>Nash Equilibrium Solver</h2>
          <p>Market maker vs informed trader · 3 × 3 strategic game</p>
        </div>
        <span className="live-pill">PURE STRATEGY</span>
      </div>

      <div className="matrix-scroll">
        <table className="payoff-table">
          <thead>
            <tr>
              <th>Market maker ↓ / Trader →</th>
              {TRADER_MODES.map((mode) => (
                <th key={mode}>{mode}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {STRATEGIES.map((strategy, row) => (
              <tr key={strategy}>
                <th>{strategy}</th>
                {matrix[row].map((cell, col) => {
                  const isEquilibrium = equilibria.some(
                    (e) => e.row === row && e.col === col
                  );

                  const isMakerBest = makerBestRows[col].includes(row);
                  const isTraderBest = traderBestCols[row].includes(col);

                  return (
                    <td
                      key={col}
                      className={isEquilibrium ? "equilibrium-cell" : ""}
                    >
                      <div className="payoff-cell">
                        <strong>
                          {cell.maker.toFixed(2)}
                        </strong>
                        <span>
                          {cell.trader.toFixed(2)}
                        </span>
                      </div>
                      {isEquilibrium && (
                        <span className="equilibrium-tag">NASH</span>
                      )}
                      {!isEquilibrium && isMakerBest && isTraderBest && (
                        <span className="best-tag">BEST RESPONSE</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="solver-result">
        {equilibria.length ? (
          <>
            <div className="result-icon">✓</div>
            <div>
              <strong>
                {equilibria.length === 1
                  ? "Pure-strategy Nash equilibrium found"
                  : `${equilibria.length} pure-strategy Nash equilibria found`}
              </strong>
              {equilibria.map((eq, i) => (
                <p key={i}>
                  Market maker: <b>{STRATEGIES[eq.row]}</b> spread · Informed
                  trader: <b>{TRADER_MODES[eq.col]}</b> · Payoffs:{" "}
                  {eq.maker.toFixed(2)} / {eq.trader.toFixed(2)}
                </p>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="result-icon warning">!</div>
            <div>
              <strong>No pure-strategy Nash equilibrium found</strong>
              <p>
                No cell is a mutual best response. A mixed-strategy solver
                would be required to find a mixed equilibrium.
              </p>
            </div>
          </>
        )}
      </div>

      <p className="footnote">
        Payoffs are calculated from the simplified model's spread revenue,
        adverse-selection exposure, volatility and trading intensity. This is
        a pure-strategy solver, not a mixed-strategy equilibrium solver.
      </p>
    </div>
  );
}

export default function App() {
  const [saved] = useState(loadSavedState);

  const [config, setConfig] = useState(
    saved?.config || {
      initialPrice: 100,
      volatility: 0.5,
      rounds: 40,
    }
  );

  const [result, setResult] = useState(saved?.result || null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ config, result })
      );
    } catch {
      setError("Unable to save the latest simulation in this browser.");
    }
  }, [config, result]);

  const metrics = useMemo(() => {
    if (!result) return null;

    return {
      spread:
        result.bids.length && result.asks.length
          ? result.asks[0].price - result.bids[0].price
          : 0,
      pnl:
        result.agents.maker.pnl +
        result.agents.executor.pnl +
        result.agents.informed.pnl,
    };
  }, [result]);

  function updateConfig(key, value) {
    setConfig((previous) => ({ ...previous, [key]: value }));
    setError("");
  }

  function run() {
    const initialPrice = Number(config.initialPrice);
    const volatility = Number(config.volatility);
    const rounds = Number(config.rounds);

    if (!Number.isFinite(initialPrice) || initialPrice <= 0) {
      setError("Initial price must be greater than zero.");
      return;
    }

    if (!Number.isFinite(volatility) || volatility < 0.1 || volatility > 2) {
      setError("Volatility must be between 0.1 and 2.0.");
      return;
    }

    if (!Number.isInteger(rounds) || rounds < 10 || rounds > 200) {
      setError("Simulation rounds must be an integer between 10 and 200.");
      return;
    }

    setRunning(true);
    setError("");
    setNotice("");

    // Defer execution so the interface can display the loading state.
    window.setTimeout(() => {
      try {
        const output = runSimulation({
          initialPrice,
          volatility,
          rounds,
        });

        setResult(output);
        setNotice("Simulation completed. All agent metrics have been recalculated.");
      } catch (err) {
        console.error(err);
        setError("Simulation failed. Please check your inputs and try again.");
      } finally {
        setRunning(false);
      }
    }, 80);
  }

  function reset() {
    const fresh = createInitialState();

    setResult(null);
    setConfig(fresh.config);
    setError("");
    setNotice("Simulation reset. Configure the market and run again.");

    localStorage.removeItem(STORAGE_KEY);
  }

  function downloadResults() {
    if (!result) return;

    const rows = [
      ["Round", "Price", "Market Maker P&L", "Executor P&L", "Informed Trader P&L", "Toxicity"],
      ...result.history.map((item) => [
        item.round,
        item.price,
        item.makerPnl.toFixed(2),
        item.executorPnl.toFixed(2),
        item.informedPnl.toFixed(2),
        item.toxicity.toFixed(3),
      ]),
    ];

    const csv = rows
      .map((row) =>
        row.map((value) => `"${String(value).replaceAll('"', '""')}"`).join(",")
      )
      .join("\n");

    const url = URL.createObjectURL(
      new Blob([csv], { type: "text/csv;charset=utf-8;" })
    );

    const link = document.createElement("a");
    link.href = url;
    link.download = "marketmind-results.csv";
    link.click();

    URL.revokeObjectURL(url);
  }

  const bids = result?.bids || [];
  const asks = result?.asks || [];
  const trades = result?.trades || [];
  const agents = result?.agents;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">M</div>
          <div>
            <h1>MarketMind</h1>
            <span>MARKET MICROSTRUCTURE LAB</span>
          </div>
        </div>

        <div className="topbar-right">
          <span className="market-status">
            <span /> VIRTUAL MARKET
          </span>
          <span className="version-label">RESEARCH PROTOTYPE</span>
        </div>
      </header>

      <main className="main-content">
        <section className="hero">
          <div>
            <div className="eyebrow">QUANTITATIVE STRATEGY ENVIRONMENT</div>
            <h1>
              Multi-Agent Market
              <span> Simulation</span>
            </h1>
            <p>
              Model competing trading agents, adaptive liquidity strategies
              and game-theoretic equilibrium in a simulated limit order book.
            </p>
          </div>

          <div className="hero-price">
            <span>LAST MARKET PRICE</span>
            <strong>{money(result?.price ?? config.initialPrice)}</strong>
            <small>
              {result ? `After ${result.round} rounds` : "Awaiting simulation"}
            </small>
          </div>
        </section>

        {error && <div className="alert error-alert">{error}</div>}
        {notice && <div className="alert success-alert">{notice}</div>}

        <section className="control-panel panel">
          <div className="panel-heading">
            <div>
              <h2>Simulation Controls</h2>
              <p>Configure the virtual exchange environment</p>
            </div>
            <span className="live-pill">LOCAL SIMULATION</span>
          </div>

          <div className="controls-grid">
            <label>
              Initial Market Price ($)
              <input
                type="number"
                min="1"
                step="0.01"
                value={config.initialPrice}
                onChange={(e) => updateConfig("initialPrice", e.target.value)}
              />
            </label>

            <label>
              Market Volatility
              <div className="range-control">
                <input
                  type="range"
                  min="0.1"
                  max="2"
                  step="0.1"
                  value={config.volatility}
                  onChange={(e) =>
                    updateConfig("volatility", Number(e.target.value))
                  }
                />
                <strong>{Number(config.volatility).toFixed(1)}</strong>
              </div>
              <small>0.1 = Low · 2.0 = High</small>
            </label>

            <label>
              Simulation Rounds
              <select
                value={config.rounds}
                onChange={(e) => updateConfig("rounds", Number(e.target.value))}
              >
                <option value="10">10 rounds</option>
                <option value="20">20 rounds</option>
                <option value="40">40 rounds</option>
                <option value="80">80 rounds</option>
                <option value="120">120 rounds</option>
                <option value="200">200 rounds</option>
              </select>
            </label>

            <div className="control-actions">
              <button
                className="primary-button"
                onClick={run}
                disabled={running}
              >
                {running ? "Running simulation..." : "▶ Run Simulation"}
              </button>

              <button className="secondary-button" onClick={reset}>
                Reset
              </button>
            </div>
          </div>
        </section>

        <section className="section-heading">
          <div>
            <h2>Market Overview</h2>
            <p>Live state of the simulated exchange</p>
          </div>
          <span className="muted">
            {result ? `ROUND ${result.round}` : "NOT STARTED"}
          </span>
        </section>

        <section className="metrics-grid">
          <Metric
            label="Last Traded Price"
            value={money(result?.price ?? config.initialPrice)}
            detail="Virtual asset price"
          />
          <Metric
            label="Best Bid"
            value={bids.length ? money(bids[0].price) : "—"}
            detail="Highest buy price"
          />
          <Metric
            label="Best Ask"
            value={asks.length ? money(asks[0].price) : "—"}
            detail="Lowest sell price"
          />
          <Metric
            label="Bid-Ask Spread"
            value={metrics ? money(metrics.spread) : "—"}
            detail="Best ask minus best bid"
          />
        </section>

        <section className="two-column">
          <OrderBook bids={bids} asks={asks} />

          <div className="panel">
            <div className="panel-heading">
              <div>
                <h2>Market Price History</h2>
                <p>Price movement across simulation rounds</p>
              </div>
            </div>
            <PriceChart history={result?.history || []} />

            <div className="market-indicators">
              <div>
                <span>Order-flow imbalance</span>
                <strong>
                  {result ? `${(result.imbalance * 100).toFixed(1)}%` : "—"}
                </strong>
              </div>
              <div>
                <span>Adverse-selection risk</span>
                <strong className={result?.toxicity > 0.5 ? "red" : "green"}>
                  {result ? `${(result.toxicity * 100).toFixed(1)}%` : "—"}
                </strong>
              </div>
            </div>
          </div>
        </section>

        <section className="section-heading">
          <div>
            <h2>Autonomous Trading Agents</h2>
            <p>Competing strategies and agent performance</p>
          </div>
        </section>

        <section className="agents-grid">
          <AgentCard
            name="Market Maker"
            role="Adaptive bid / ask liquidity provider"
            icon="↔"
            pnl={agents?.maker.pnl || 0}
            inventory={agents?.maker.inventory || 0}
            orders={agents?.maker.orders || 0}
          />

          <AgentCard
            name="Institutional Executor"
            role="Large-order execution algorithm"
            icon="◈"
            pnl={agents?.executor.pnl || 0}
            inventory={agents?.executor.inventory || 0}
            orders={agents?.executor.orders || 0}
          />

          <AgentCard
            name="Informed Trader"
            role="Private-signal-driven trading agent"
            icon="⌁"
            pnl={agents?.informed.pnl || 0}
            inventory={agents?.informed.inventory || 0}
            orders={agents?.informed.orders || 0}
          />
        </section>

        <section className="two-column">
          <NashPanel equilibrium={result?.equilibrium || null} />

          <div className="panel">
            <div className="panel-heading">
              <div>
                <h2>Execution & Risk Analysis</h2>
                <p>Simulation performance indicators</p>
              </div>
            </div>

            <div className="risk-list">
              <div>
                <span>Institutional execution cost</span>
                <strong>{result ? money(agents.executor.cost) : "—"}</strong>
              </div>
              <div>
                <span>Executed quantity</span>
                <strong>{result ? agents.executor.filled : "—"}</strong>
              </div>
              <div>
                <span>Informed trader orders</span>
                <strong>{result ? agents.informed.orders : "—"}</strong>
              </div>
              <div>
                <span>Market maker inventory</span>
                <strong>{result ? agents.maker.inventory : "—"}</strong>
              </div>
              <div>
                <span>Total recorded trades</span>
                <strong>{result ? trades.length : "—"}</strong>
              </div>
              <div>
                <span>Combined marked-to-market P&L</span>
                <strong className={metrics?.pnl >= 0 ? "green" : "red"}>
                  {metrics ? signed(metrics.pnl) : "—"}
                </strong>
              </div>
            </div>

            <div className="risk-note">
              <strong>Risk interpretation</strong>
              <p>
                Higher order-flow imbalance and toxicity indicate a greater
                potential for adverse selection. The market maker responds
                by widening quotes and adjusting for inventory.
              </p>
            </div>
          </div>
        </section>

        <section className="two-column">
          <div className="panel">
            <div className="panel-heading">
              <div>
                <h2>Recent Executed Trades</h2>
                <p>Latest trades recorded by the matching engine</p>
              </div>
            </div>

            {trades.length ? (
              <div className="trade-list">
                {trades.slice(0, 8).map((trade) => (
                  <div className="trade-row" key={trade.id}>
                    <span className={trade.side === "buy" ? "green" : "red"}>
                      {trade.side.toUpperCase()}
                    </span>
                    <strong>{money(trade.price)}</strong>
                    <span>{trade.quantity} units</span>
                    <small>
                      {trade.buyer} / {trade.seller}
                    </small>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-state">
                <p>No executed trades yet. Run the simulation to populate this table.</p>
              </div>
            )}
          </div>

          <div className="panel">
            <div className="panel-heading">
              <div>
                <h2>Simulation Event Log</h2>
                <p>Agent and market activity</p>
              </div>
            </div>

            {result?.logs?.length ? (
              <div className="event-list">
                {result.logs.map((log) => (
                  <div key={log.id}>
                    <span className="event-dot" />
                    <p>{log.message}</p>
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-state">
                <p>Simulation events will appear here.</p>
              </div>
            )}
          </div>
        </section>

        <section className="bottom-actions">
          <div>
            <h3>Simulation report</h3>
            <p>Export the round-by-round price and performance history.</p>
          </div>

          <button
            className="secondary-button"
            onClick={downloadResults}
            disabled={!result}
          >
            ↓ Export CSV
          </button>
        </section>

        <footer>
          <div className="brand footer-brand">
            <div className="brand-mark">M</div>
            <div>
              <h1>MarketMind</h1>
              <span>MARKET MICROSTRUCTURE LAB</span>
            </div>
          </div>

          <p>
            Educational simulation only. Not connected to a real exchange.
            No investment or trading advice.
          </p>
        </footer>
      </main>
    </div>
  );
}