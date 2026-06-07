import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { parse } from "csv-parse/sync";

dotenv.config();

const app = express();

app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SCHEDULE_CSV_URL = process.env.SCHEDULE_CSV_URL;
const API_KEY = process.env.API_KEY;

function requireApiKey(req, res, next) {
  if (!API_KEY) return next();

  const key = req.header("x-api-key");

  if (key !== API_KEY) {
    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  next();
}

function normalize(value) {
  return String(value || "").toLowerCase().trim();
}

function includesLoose(value, search) {
  return normalize(value).includes(normalize(search));
}

function isFinal(game) {
  return (
    normalize(game.status) === "final" &&
    Number.isFinite(game.home_score) &&
    Number.isFinite(game.away_score)
  );
}

function teamMatches(game, team) {
  return includesLoose(game.home_team, team) || includesLoose(game.away_team, team);
}

function parseGameDateTime(game) {
  const parsed = new Date(`${game.date} ${game.time}`);

  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed;
}

async function getSchedule() {
  if (!SCHEDULE_CSV_URL) {
    throw new Error("Missing SCHEDULE_CSV_URL");
  }

  const response = await fetch(SCHEDULE_CSV_URL);

  if (!response.ok) {
    throw new Error(`Failed to fetch schedule CSV: ${response.status}`);
  }

  const csv = await response.text();

  const rows = parse(csv, {
    columns: true,
    skip_empty_lines: true,
    trim: true
  });

  return rows.map((row) => ({
    division: row.division || "",
    pool: row.pool || "",
    game_id: row.game_id || "",
    date: row.date || "",
    time: row.time || "",
    field: row.field || "",
    home_team: row.home_team || "",
    away_team: row.away_team || "",
    home_score: row.home_score === "" ? null : Number(row.home_score),
    away_score: row.away_score === "" ? null : Number(row.away_score),
    status: row.status || "",
    game_type: row.game_type || ""
  }));
}

function createTeamStanding(team, division, pool) {
  return {
    team,
    division,
    pool,
    played: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    points_for: 0,
    points_against: 0,
    point_difference: 0,
    standings_points: 0
  };
}

function applyGameToStandings(table, game) {
  const home = game.home_team;
  const away = game.away_team;

  if (!table[home]) {
    table[home] = createTeamStanding(home, game.division, game.pool);
  }

  if (!table[away]) {
    table[away] = createTeamStanding(away, game.division, game.pool);
  }

  const homeRow = table[home];
  const awayRow = table[away];

  homeRow.played += 1;
  awayRow.played += 1;

  homeRow.points_for += game.home_score;
  homeRow.points_against += game.away_score;

  awayRow.points_for += game.away_score;
  awayRow.points_against += game.home_score;

  if (game.home_score > game.away_score) {
    homeRow.wins += 1;
    awayRow.losses += 1;
    homeRow.standings_points += 3;
  } else if (game.home_score < game.away_score) {
    awayRow.wins += 1;
    homeRow.losses += 1;
    awayRow.standings_points += 3;
  } else {
    homeRow.draws += 1;
    awayRow.draws += 1;
    homeRow.standings_points += 1;
    awayRow.standings_points += 1;
  }

  homeRow.point_difference = homeRow.points_for - homeRow.points_against;
  awayRow.point_difference = awayRow.points_for - awayRow.points_against;
}

function sortStandings(a, b) {
  return (
    b.standings_points - a.standings_points ||
    b.point_difference - a.point_difference ||
    b.points_for - a.points_for ||
    a.team.localeCompare(b.team)
  );
}

app.get("/", (req, res) => {
  res.json({
    service: "Stampede Sevens Tournament API",
    endpoints: [
      "/health",
      "/schedule?team=TEAM_NAME",
      "/next-game?team=TEAM_NAME",
      "/scores?team=TEAM_NAME",
      "/scores?division=DIVISION_NAME",
      "/standings?division=DIVISION_NAME",
      "/standings?division=DIVISION_NAME&pool=POOL_NAME",
      "/team-summary?team=TEAM_NAME"
    ]
  });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "Stampede Sevens Tournament API"
  });
});

app.get("/schedule", requireApiKey, async (req, res) => {
  try {
    const { team } = req.query;

    if (!team) {
      return res.status(400).json({
        error: "Missing team query parameter"
      });
    }

    const games = await getSchedule();

    const matches = games.filter((game) => teamMatches(game, team));

    res.json({
      team,
      count: matches.length,
      games: matches
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.get("/next-game", requireApiKey, async (req, res) => {
  try {
    const { team } = req.query;

    if (!team) {
      return res.status(400).json({
        error: "Missing team query parameter"
      });
    }

    const now = new Date();
    const games = await getSchedule();

    const upcoming = games
      .filter((game) => teamMatches(game, team))
      .filter((game) => !isFinal(game))
      .map((game) => ({
        ...game,
        parsedDateTime: parseGameDateTime(game)
      }))
      .filter((game) => game.parsedDateTime && game.parsedDateTime >= now)
      .sort((a, b) => a.parsedDateTime - b.parsedDateTime);

    const nextGame = upcoming[0];

    if (!nextGame) {
      return res.json({
        team,
        found: false,
        message: `No upcoming games found for ${team}.`
      });
    }

    delete nextGame.parsedDateTime;

    res.json({
      team,
      found: true,
      next_game: nextGame
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.get("/scores", requireApiKey, async (req, res) => {
  try {
    const { division, pool, team } = req.query;
    const games = await getSchedule();

    let matches = games.filter(isFinal);

    if (division) {
      matches = matches.filter((game) => includesLoose(game.division, division));
    }

    if (pool) {
      matches = matches.filter((game) => includesLoose(game.pool, pool));
    }

    if (team) {
      matches = matches.filter((game) => teamMatches(game, team));
    }

    res.json({
      count: matches.length,
      games: matches
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.get("/standings", requireApiKey, async (req, res) => {
  try {
    const { division, pool } = req.query;

    if (!division) {
      return res.status(400).json({
        error: "Missing division query parameter"
      });
    }

    const games = await getSchedule();

    const finalGames = games.filter((game) => {
      const divisionMatch = includesLoose(game.division, division);
      const poolMatch = pool ? includesLoose(game.pool, pool) : true;
      const isPoolGame = normalize(game.game_type) === "pool";

      return divisionMatch && poolMatch && isPoolGame && isFinal(game);
    });

    const table = {};

    finalGames.forEach((game) => {
      applyGameToStandings(table, game);
    });

    const standings = Object.values(table)
      .sort(sortStandings)
      .map((row, index) => ({
        rank: index + 1,
        ...row
      }));

    res.json({
      division,
      pool: pool || "All pools",
      games_counted: finalGames.length,
      standings
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.get("/team-summary", requireApiKey, async (req, res) => {
  try {
    const { team } = req.query;

    if (!team) {
      return res.status(400).json({
        error: "Missing team query parameter"
      });
    }

    const games = await getSchedule();

    const teamGames = games.filter((game) => teamMatches(game, team));
    const finalGames = teamGames.filter(isFinal);

    const table = {};

    finalGames
      .filter((game) => normalize(game.game_type) === "pool")
      .forEach((game) => {
        applyGameToStandings(table, game);
      });

    const teamStanding =
      Object.values(table).find((row) => includesLoose(row.team, team)) || null;

    const recent_results = finalGames.map((game) => ({
      game_id: game.game_id,
      division: game.division,
      pool: game.pool,
      home_team: game.home_team,
      away_team: game.away_team,
      home_score: game.home_score,
      away_score: game.away_score,
      field: game.field,
      date: game.date,
      time: game.time,
      status: game.status
    }));

    const upcomingGames = teamGames
      .filter((game) => !isFinal(game))
      .map((game) => ({
        ...game,
        parsedDateTime: parseGameDateTime(game)
      }))
      .filter((game) => game.parsedDateTime)
      .sort((a, b) => a.parsedDateTime - b.parsedDateTime);

    const next_game = upcomingGames[0] || null;

    if (next_game) {
      delete next_game.parsedDateTime;
    }

    res.json({
      team,
      standing: teamStanding,
      recent_results,
      next_game
    });
  } catch (error) {
    res.status(500).json({
      error: error.message
    });
  }
});

app.listen(PORT, () => {
  console.log(`Tournament API running on port ${PORT}`);
});