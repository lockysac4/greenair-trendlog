const http = require("http");
const fs = require("fs");
const path = require("path");
const net = require("net");
const crypto = require("crypto");
const { Pool } = require("pg");
const nodemailer = require("nodemailer");


/*
==================================================
GREENAIR TRENDLOG
==================================================

LIVE BMS POLL:
Every 3 seconds

LIVE WEB TREND:
Every 15 seconds

PERMANENT POSTGRES HISTORY:
Every 1 minute

EMAIL REPORT:
Every 8 hours

EMAIL CONTENT:
Previous 8 hours of PostgreSQL history
attached as CSV.

==================================================
*/


/*
==================================================
BMS CONNECTION
==================================================
*/

const BMS_HOST =
  process.env.BMS_HOST ||
  "bms.biancoprecast.com.au";


const BMS_PORT =
  Number(
    process.env.BMS_PORT ||
    502
  );


const UNIT_ID =
  Number(
    process.env.UNIT_ID ||
    69
  );


const PORT =
  Number(
    process.env.PORT ||
    10000
  );


const T_BEAMS_HOST =
  process.env.T_BEAMS_HOST ||
  "bms.biancoprecast.com.au";


const T_BEAMS_PORT =
  Number(
    process.env.T_BEAMS_PORT ||
    505
  );


const T_BEAMS_UNIT_ID =
  Number(
    process.env.T_BEAMS_UNIT_ID ||
    68
  );


/*
==================================================
DATABASE
==================================================
*/

const DATABASE_URL =
  process.env.DATABASE_URL ||
  "";


let db =
  null;


if (
  DATABASE_URL
) {

  db =
    new Pool({

      connectionString:
        DATABASE_URL,

      max:
        5,

      idleTimeoutMillis:
        30000,

      connectionTimeoutMillis:
        10000

    });

}


/*
==================================================
EMAIL CONFIGURATION
==================================================
*/

const EMAIL_USER =
  process.env.EMAIL_USER ||
  "";


const EMAIL_APP_PASSWORD =
  process.env.EMAIL_APP_PASSWORD ||
  "";


const EMAIL_TO =
  process.env.EMAIL_TO ||
  "greenair.controls@gmail.com";


const EMAIL_REPORT_HOURS =
  8;


const EMAIL_REPORT_MS =
  EMAIL_REPORT_HOURS *
  60 *
  60 *
  1000;


let emailTransporter =
  null;


let emailConfigured =
  false;


let emailConnected =
  false;


let lastEmailAt =
  null;


let lastEmailError =
  null;


let nextEmailAt =
  null;


let emailTimer =
  null;


/*
==================================================
EMAIL ALARM SYSTEM CONFIGURATION
==================================================
*/

const ALARM_POLL_MS =
  Math.max(
    5000,
    Number(
      process.env.ALARM_POLL_MS ||
      10000
    ) || 10000
  );


const ALARM_NOTIFY_RETRY_MS =
  60 * 1000;


const EMAIL_ALARM_POINTS = [
  {
    key: "planks_boiler_fault",
    system: "planks",
    systemName: "Planks",
    alarmName: "Boiler Fault",
    host: BMS_HOST,
    port: BMS_PORT,
    unitId: UNIT_ID,
    register: 8115,
    activeValue: 1
  },
  {
    key: "planks_loss_water_flow",
    system: "planks",
    systemName: "Planks",
    alarmName: "Loss of Water Flow",
    host: BMS_HOST,
    port: BMS_PORT,
    unitId: UNIT_ID,
    register: 8117,
    activeValue: 1
  },
  {
    key: "tbeams_boiler_fault",
    system: "tbeams",
    systemName: "T-Beams",
    alarmName: "Boiler Fault",
    host: T_BEAMS_HOST,
    port: T_BEAMS_PORT,
    unitId: T_BEAMS_UNIT_ID,
    register: 8115,
    activeValue: 1
  },
  {
    key: "tbeams_loss_water_flow",
    system: "tbeams",
    systemName: "T-Beams",
    alarmName: "Loss of Water Flow",
    host: T_BEAMS_HOST,
    port: T_BEAMS_PORT,
    unitId: T_BEAMS_UNIT_ID,
    register: 8117,
    activeValue: 1
  }
];


let alarmPolling =
  false;


let alarmLastPollAt =
  null;


let alarmLastError =
  null;


/*
==================================================
DROPBOX OAUTH CONFIGURATION
==================================================
*/

const DROPBOX_APP_KEY =
  process.env.DROPBOX_APP_KEY ||
  "";


const DROPBOX_APP_SECRET =
  process.env.DROPBOX_APP_SECRET ||
  "";


const DROPBOX_REDIRECT_URI =
  process.env.DROPBOX_REDIRECT_URI ||
  "https://greenair-trendlog.onrender.com/dropbox/callback";


const dropboxOAuthStates =
  new Map();


function createDropboxOAuthState() {

  const state =
    crypto
      .randomBytes(24)
      .toString("hex");


  dropboxOAuthStates.set(
    state,
    Date.now() + 10 * 60 * 1000
  );


  return state;

}


function consumeDropboxOAuthState(
  state
) {

  const expiresAt =
    dropboxOAuthStates.get(
      state
    );


  dropboxOAuthStates.delete(
    state
  );


  if (
    !expiresAt
    ||
    expiresAt <
    Date.now()
  ) {

    return false;

  }


  return true;

}


/*
==================================================
CREATE EMAIL TRANSPORTER
==================================================
*/

if (
  EMAIL_USER &&
  EMAIL_APP_PASSWORD
) {

  emailTransporter =

    nodemailer.createTransport({

      service:
        "gmail",

      auth: {

        user:
          EMAIL_USER,

        pass:
          EMAIL_APP_PASSWORD

      }

    });


  emailConfigured =
    true;

}


/*
==================================================
AUTHENTICATION / USER MANAGEMENT
==================================================
*/

const MASTER_USERNAME =
  (process.env.MASTER_USERNAME || "")
    .trim();


const MASTER_PASSWORD =
  process.env.MASTER_PASSWORD ||
  "";


const SESSION_HOURS =
  12;


const SESSION_MS =
  SESSION_HOURS *
  60 *
  60 *
  1000;


/*
==================================================
NORMALISE USERNAME
==================================================
*/

function normaliseUsername(
  value
) {

  return String(
    value || ""
  ).trim();

}


/*
==================================================
PASSWORD HASHING
==================================================
*/

function hashPassword(
  password,
  saltHex = null
) {

  const salt =
    saltHex

    ?

    Buffer.from(
      saltHex,
      "hex"
    )

    :

    crypto.randomBytes(
      16
    );


  const hash =
    crypto.scryptSync(

      String(password),

      salt,

      64

    );


  return (

    salt.toString("hex")

    +

    ":"

    +

    hash.toString("hex")

  );

}


/*
==================================================
VERIFY PASSWORD
==================================================
*/

function verifyPassword(
  password,
  stored
) {

  try {

    const [
      saltHex,
      hashHex
    ] =

      String(
        stored || ""
      ).split(":");


    if (
      !saltHex ||
      !hashHex
    ) {

      return false;

    }


    const candidate =

      crypto.scryptSync(

        String(password),

        Buffer.from(
          saltHex,
          "hex"
        ),

        64

      );


    const expected =

      Buffer.from(
        hashHex,
        "hex"
      );


    return (

      candidate.length ===
      expected.length

      &&

      crypto.timingSafeEqual(
        candidate,
        expected
      )

    );

  }

  catch {

    return false;

  }

}


/*
==================================================
COOKIE PARSER
==================================================
*/

function parseCookies(
  request
) {

  const result = {};


  for (

    const part

    of

    String(
      request.headers.cookie || ""
    ).split(";")

  ) {

    const i =
      part.indexOf("=");


    if (
      i > 0
    ) {

      result[
        part.slice(
          0,
          i
        ).trim()
      ] =

        decodeURIComponent(

          part.slice(
            i + 1
          ).trim()

        );

    }

  }


  return result;

}
function readJsonBody(request, limit = 32768) {

  return new Promise(
    (resolve, reject) => {

      let body = "";

      request.on(
        "data",
        chunk => {

          body += chunk;

          if (
            body.length > limit
          ) {

            reject(
              new Error("Request too large")
            );

            request.destroy();

          }

        }
      );


      request.on(
        "end",
        () => {

          try {

            resolve(
              body
                ? JSON.parse(body)
                : {}
            );

          }

          catch {

            reject(
              new Error("Invalid JSON")
            );

          }

        }
      );


      request.on(
        "error",
        reject
      );

    }
  );

}


/*
==================================================
SESSION COOKIE
==================================================
*/

function setSessionCookie(
  response,
  token
) {

  response.setHeader(

    "Set-Cookie",

    `greenair_session=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_HOURS * 3600}`

  );

}


function clearSessionCookie(
  response
) {

  response.setHeader(

    "Set-Cookie",

    "greenair_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0"

  );

}


/*
==================================================
INITIALISE AUTHENTICATION DATABASE
==================================================
*/

async function initialiseAuthentication() {

  if (
    !db
  ) {

    return;

  }


  /*
  USERS
  */

  await db.query(`

    CREATE TABLE IF NOT EXISTS app_users (

      id BIGSERIAL PRIMARY KEY,

      username TEXT UNIQUE NOT NULL,

      password_hash TEXT NOT NULL,

      role TEXT NOT NULL
        CHECK (
          role IN ('master','user')
        ),

      active BOOLEAN NOT NULL
        DEFAULT TRUE,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

      last_login_at TIMESTAMPTZ

    )

  `);


  /*
  SESSIONS
  */

  await db.query(`

    CREATE TABLE IF NOT EXISTS app_sessions (

      token_hash TEXT PRIMARY KEY,

      user_id BIGINT NOT NULL
        REFERENCES app_users(id)
        ON DELETE CASCADE,

      created_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

      expires_at TIMESTAMPTZ NOT NULL

    )

  `);


  await db.query(`

    CREATE INDEX IF NOT EXISTS
      app_sessions_expires_idx

    ON app_sessions(expires_at)

  `);


  /*
  MANUAL OVERRIDE AUDIT LOG
  Immutable operational history of authenticated override writes.
  */

  await db.query(`

    CREATE TABLE IF NOT EXISTS manual_override_audit (

      id BIGSERIAL PRIMARY KEY,

      user_id BIGINT,

      username TEXT NOT NULL,

      user_role TEXT NOT NULL,

      system_key TEXT NOT NULL,

      system_name TEXT NOT NULL,

      host TEXT NOT NULL,

      port INTEGER NOT NULL,

      unit_id INTEGER NOT NULL,

      control_key TEXT NOT NULL,

      control_name TEXT NOT NULL,

      register INTEGER NOT NULL,

      old_value INTEGER,

      requested_value INTEGER NOT NULL,

      readback_value INTEGER,

      success BOOLEAN NOT NULL DEFAULT FALSE,

      error TEXT,

      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

    )

  `);


  await db.query(`

    CREATE INDEX IF NOT EXISTS
      manual_override_audit_created_at_idx

    ON manual_override_audit(created_at DESC)

  `);


  await db.query(`

    CREATE INDEX IF NOT EXISTS
      manual_override_audit_username_idx

    ON manual_override_audit(lower(username))

  `);


  /*
  CREATE MASTER ACCOUNT
  */

  if (
    MASTER_USERNAME &&
    MASTER_PASSWORD
  ) {

    const existing =

      await db.query(

        `

        SELECT id

        FROM app_users

        WHERE
          lower(username) =
          lower($1)

        LIMIT 1

        `,

        [
          MASTER_USERNAME
        ]

      );


    if (
      existing.rowCount === 0
    ) {

      await db.query(

        `

        INSERT INTO app_users (

          username,
          password_hash,
          role,
          active

        )

        VALUES (

          $1,
          $2,
          'master',
          TRUE

        )

        `,

        [

          MASTER_USERNAME,

          hashPassword(
            MASTER_PASSWORD
          )

        ]

      );


      console.log(
        "Master TrendLog account created."
      );

    }

    else {

      await db.query(

        `

        UPDATE app_users

        SET
          role = 'master',
          active = TRUE

        WHERE id = $1

        `,

        [
          existing.rows[0].id
        ]

      );

    }

  }

  else {

    console.warn(

      "MASTER_USERNAME / MASTER_PASSWORD not configured. No automatic master account can be created."

    );

  }


  /*
  REMOVE EXPIRED SESSIONS
  */

  await db.query(`

    DELETE FROM app_sessions

    WHERE expires_at <= NOW()

  `);


  console.log(
    "TrendLog authentication database ready."
  );

}


/*
==================================================
GET AUTHENTICATED USER
==================================================
*/

async function getAuthenticatedUser(
  request
) {

  if (
    !db
  ) {

    return null;

  }


  const token =

    parseCookies(
      request
    ).greenair_session;


  if (
    !token
  ) {

    return null;

  }


  const tokenHash =

    crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");


  const result =

    await db.query(

      `

      SELECT

        u.id,
        u.username,
        u.role,
        u.active,
        s.expires_at

      FROM app_sessions s

      JOIN app_users u
        ON u.id = s.user_id

      WHERE
        s.token_hash = $1

      AND
        s.expires_at > NOW()

      AND
        u.active = TRUE

      LIMIT 1

      `,

      [
        tokenHash
      ]

    );


  return (
    result.rows[0] ||
    null
  );

}


/*
==================================================
CREATE LOGIN SESSION
==================================================
*/

async function createSession(
  response,
  userId
) {

  const token =

    crypto
      .randomBytes(32)
      .toString("hex");


  const tokenHash =

    crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");


  await db.query(

    `

    INSERT INTO app_sessions (

      token_hash,
      user_id,
      expires_at

    )

    VALUES (

      $1,
      $2,
      NOW() +
      ($3 * INTERVAL '1 millisecond')

    )

    `,

    [
      tokenHash,
      userId,
      SESSION_MS
    ]

  );


  setSessionCookie(
    response,
    token
  );

}


/*
==================================================
DELETE LOGIN SESSION
==================================================
*/

async function deleteSession(
  request
) {

  if (
    !db
  ) {

    return;

  }


  const token =

    parseCookies(
      request
    ).greenair_session;


  if (
    !token
  ) {

    return;

  }


  const tokenHash =

    crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");


  await db.query(

    `

    DELETE FROM app_sessions

    WHERE token_hash = $1

    `,

    [
      tokenHash
    ]

  );

}


/*
==================================================
TIMING
==================================================
*/

const POLL_MS =
  3000;


const LIVE_SAMPLE_MS =
  15000;


const HISTORY_INTERVAL_MINUTES =
  1;


const MAX_LIVE_SAMPLES =
  5760;


/*
==================================================
MODBUS POINTS
==================================================
*/

const POINTS = [

  {
    id:
      "in1",

    name:
      "Planks In",

    register:
      7485,

    kind:
      "analog"
  },


  {
    id:
      "in2",

    name:
      "Planks Out",

    register:
      7487,

    kind:
      "analog"
  },


  {
    id:
      "in3",

    name:
      "Ambient",

    register:
      7499,

    kind:
      "analog"
  },


  {
    id:
      "in4",

    name:
      "Planks Concrete",

    register:
      7491,

    kind:
      "analog"
  },


  {
    id:
      "in5",

    name:
      "Planks Tank",

    register:
      7493,

    kind:
      "analog"
  },


  {
    id:
      "diff",

    name:
      "Ambient - Concrete Differential",

    register:
      7503,

    kind:
      "signedAnalog"
  }

];

/*
==================================================
PLANKS MANUAL CONTROL WRITE POINTS
STRICT ALLOW-LIST
==================================================
*/

const PLANKS_WRITE_POINTS = {
  rotaryMode: { name: "Planks Rotary AUTO / MANUAL", register: 7873, min: 0, max: 1 },
  rotaryPosition: { name: "Planks Rotary ON / OFF", register: 7495, min: 0, max: 1 },


  boilerEnable: {
    name: "Boiler Override",
    register: 8115,
    min: 0,
    max: 1
  },

  pumpEnable: {
    name: "Pump Override",
    register: 8113,
    min: 0,
    max: 1
  },

  secondaryPump: {
    name: "Planks Secondary Pump",
    register: 7117,
    min: 0,
    max: 100
  },

  appOverride: {
    name: "AUTO / MANUAL",
    register: 8111,
    min: 0,
    max: 1
  }

};


/*
==================================================
T-BEAMS MANUAL CONTROL WRITE POINTS
PORT 505 / UNIT 68
STRICT ALLOW-LIST
==================================================
*/

const T_BEAMS_WRITE_POINTS = {

  boilerEnable: {
    name: "T-Beams Boiler Override",
    register: 8115,
    min: 0,
    max: 1
  },

  pumpEnable: {
    name: "T-Beams Pump Override",
    register: 8113,
    min: 0,
    max: 1
  },

  appOverride: {
    name: "T-Beams AUTO / MANUAL",
    register: 8111,
    min: 0,
    max: 1
  }

};

// IN6 uses the controller's input-specific mode, separate from appOverride.
const T_BEAMS_ROTARY_POINTS = {
  rotaryMode: { name: "T-Beams Rotary AUTO / MANUAL", register: 7873, min: 0, max: 1 },
  rotaryPosition: { name: "T-Beams Rotary ON / OFF", register: 7495, min: 0, max: 1 }
};
let tBeamsRotaryWriteInProgress = false;


/*
==================================================
T-BEAMS READ-ONLY MODBUS POINTS
PORT 505 / UNIT 68
==================================================
*/

const T_BEAMS_POINTS = [
  // T-Beams temperatures are signed 32-bit integers scaled by 1000.
  // Each point uses HIGH/sign word first, LOW word second.
  { id: "in1", name: "T - Beams In", highRegister: 7484, register: 7485, kind: "signed32Analog" },
  { id: "in2", name: "T - Beams Out", highRegister: 7486, register: 7487, kind: "signed32Analog" },
  { id: "ambient", name: "Ambient", highRegister: 8136, register: 8137, kind: "signed32Analog" },
  { id: "in4", name: "T - Beams Concrete", highRegister: 7490, register: 7491, kind: "signed32Analog" },
  { id: "in5", name: "T - Beams Tank", highRegister: 7492, register: 7493, kind: "signed32Analog" },
  { id: "diff", name: "Ambient - Concrete Differential", highRegister: 7502, register: 7503, kind: "signed32Analog" }
];


let tBeamsTransactionId = 1;
let tBeamsPolling = false;
let tBeamsLiveHistory = [];
const tBeamsStreamClients = new Set();


let tBeamsLatest = {
  ok: false,
  status: "starting",
  error: null,
  host: T_BEAMS_HOST,
  port: T_BEAMS_PORT,
  unitId: T_BEAMS_UNIT_ID,
  function: 3,
  results: [],
  timestamp: null
};



/*
==================================================
STATE
==================================================
*/

let transactionId =
  1;


let polling =
  false;


let liveHistory =
  [];


const streamClients =
  new Set();


let latest = {

  ok:
    false,

  status:
    "starting",

  error:
    null,

  host:
    BMS_HOST,

  port:
    BMS_PORT,

  unitId:
    UNIT_ID,

  function:
    3,

  results:
    [],

  timestamp:
    null

};


/*
==================================================
LOGGER STATUS
==================================================
*/

let databaseConnected =
  false;


let lastArchiveAt =
  null;


let lastArchiveError =
  null;


let nextArchiveAt =
  null;


let archiveTimer =
  null;


let lastTBeamsArchiveAt =
  null;


let lastTBeamsArchiveError =
  null;

/*
==================================================
DATABASE SETUP
==================================================
*/

async function initialiseDatabase() {

  if (
    !db
  ) {

    databaseConnected =
      false;


    console.error(
      "DATABASE_URL is not configured."
    );


    return;

  }


  try {

    /*
    TREND HISTORY TABLE
    */

    await db.query(`

      CREATE TABLE IF NOT EXISTS trend_history (

        id BIGSERIAL PRIMARY KEY,

        recorded_at TIMESTAMPTZ NOT NULL,

        planks_in DOUBLE PRECISION NOT NULL,

        planks_out DOUBLE PRECISION NOT NULL,

        ambient DOUBLE PRECISION NOT NULL,

        planks_concrete DOUBLE PRECISION NOT NULL,

        planks_tank DOUBLE PRECISION NOT NULL,

        ambient_concrete_diff DOUBLE PRECISION NOT NULL

      )

    `);


    await db.query(`

      CREATE INDEX IF NOT EXISTS
      trend_history_recorded_at_idx

      ON trend_history(recorded_at)

    `);


    /*
    T-BEAMS PERMANENT TREND HISTORY TABLE
    Mirrors the proven Planks one-minute PostgreSQL logger.
    */

    await db.query(`

      CREATE TABLE IF NOT EXISTS tbeams_trend_history (

        id BIGSERIAL PRIMARY KEY,

        recorded_at TIMESTAMPTZ NOT NULL,

        tbeams_in DOUBLE PRECISION NOT NULL,

        tbeams_out DOUBLE PRECISION NOT NULL,

        ambient DOUBLE PRECISION NOT NULL,

        tbeams_concrete DOUBLE PRECISION NOT NULL,

        tbeams_tank DOUBLE PRECISION NOT NULL,

        ambient_concrete_diff DOUBLE PRECISION NOT NULL

      )

    `);


    await db.query(`

      CREATE INDEX IF NOT EXISTS
      tbeams_trend_history_recorded_at_idx

      ON tbeams_trend_history(recorded_at)

    `);


    /*
    EMAIL REPORT LOG TABLE
    */

    await db.query(`

      CREATE TABLE IF NOT EXISTS trend_email_reports (

        id BIGSERIAL PRIMARY KEY,

        report_key TEXT UNIQUE NOT NULL,

        period_from TIMESTAMPTZ NOT NULL,

        period_to TIMESTAMPTZ NOT NULL,

        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        recipient TEXT NOT NULL,

        row_count INTEGER NOT NULL DEFAULT 0

      )

    `);


    /*
    EMAIL ALARM RECIPIENTS
    */

    await db.query(`

      CREATE TABLE IF NOT EXISTS email_alarm_recipients (

        id BIGSERIAL PRIMARY KEY,

        name TEXT NOT NULL DEFAULT '',

        email TEXT UNIQUE NOT NULL,

        planks_alarms BOOLEAN NOT NULL DEFAULT TRUE,

        tbeams_alarms BOOLEAN NOT NULL DEFAULT TRUE,

        enabled BOOLEAN NOT NULL DEFAULT TRUE,

        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

      )

    `);


    /*
    PERSISTED ALARM STATE
    Prevents duplicate alarm emails after server restarts.
    */

    await db.query(`

      CREATE TABLE IF NOT EXISTS email_alarm_states (

        alarm_key TEXT PRIMARY KEY,

        system_key TEXT NOT NULL,

        system_name TEXT NOT NULL,

        alarm_name TEXT NOT NULL,

        host TEXT NOT NULL,

        port INTEGER NOT NULL,

        unit_id INTEGER NOT NULL,

        register INTEGER NOT NULL,

        active_value INTEGER NOT NULL DEFAULT 1,

        raw_value INTEGER,

        active BOOLEAN NOT NULL DEFAULT FALSE,

        notified_active BOOLEAN NOT NULL DEFAULT FALSE,

        last_changed_at TIMESTAMPTZ,

        last_notification_attempt_at TIMESTAMPTZ,

        last_email_at TIMESTAMPTZ,

        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()

      )

    `);


    /*
    ALARM EMAIL EVENT LOG
    */

    await db.query(`

      CREATE TABLE IF NOT EXISTS email_alarm_events (

        id BIGSERIAL PRIMARY KEY,

        alarm_key TEXT NOT NULL,

        system_key TEXT NOT NULL,

        alarm_name TEXT NOT NULL,

        unit_id INTEGER NOT NULL,

        register INTEGER NOT NULL,

        raw_value INTEGER,

        event_type TEXT NOT NULL,

        event_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        recipients TEXT[] NOT NULL DEFAULT '{}',

        sent_count INTEGER NOT NULL DEFAULT 0,

        success BOOLEAN NOT NULL DEFAULT FALSE,

        error TEXT

      )

    `);


    await db.query(`

      CREATE INDEX IF NOT EXISTS
        email_alarm_events_event_at_idx

      ON email_alarm_events(event_at)

    `);


    /*
    RECOVER LAST ARCHIVE
    */

    const previousArchive =

      await db.query(`

        SELECT

          MAX(recorded_at)
          AS last_archive

        FROM trend_history

      `);


    if (

      previousArchive.rows[0]

      &&

      previousArchive.rows[0]
        .last_archive

    ) {

      lastArchiveAt =

        new Date(

          previousArchive.rows[0]
            .last_archive

        );

    }


    /*
    RECOVER LAST T-BEAMS ARCHIVE
    */

    const previousTBeamsArchive =

      await db.query(`

        SELECT

          MAX(recorded_at)
          AS last_archive

        FROM tbeams_trend_history

      `);


    if (

      previousTBeamsArchive.rows[0]

      &&

      previousTBeamsArchive.rows[0]
        .last_archive

    ) {

      lastTBeamsArchiveAt =

        new Date(

          previousTBeamsArchive.rows[0]
            .last_archive

        );

    }


    /*
    RECOVER LAST EMAIL TIME
    */

    const previousEmail =

      await db.query(`

        SELECT

          MAX(sent_at)
          AS last_email

        FROM trend_email_reports

      `);


    if (

      previousEmail.rows[0]

      &&

      previousEmail.rows[0]
        .last_email

    ) {

      lastEmailAt =

        new Date(

          previousEmail.rows[0]
            .last_email

        );

    }


    databaseConnected =
      true;


    lastArchiveError =
      null;


    console.log(
      "PostgreSQL history database ready."
    );

  }


  catch (
    error
  ) {

    databaseConnected =
      false;


    lastArchiveError =
      error.message;


    console.error(

      "Database setup failed:",

      error.message

    );

  }

}


/*
==================================================
EMAIL CONNECTION TEST
==================================================
*/

async function initialiseEmail() {

  if (
    !emailTransporter
  ) {

    emailConfigured =
      false;


    emailConnected =
      false;


    console.log(
      "Email is not configured yet."
    );


    return;

  }


  try {

    await emailTransporter.verify();


    emailConnected =
      true;


    lastEmailError =
      null;


    console.log(
      "Email SMTP connection ready."
    );

  }


  catch (
    error
  ) {

    emailConnected =
      false;


    lastEmailError =
      error.message;


    console.error(

      "Email SMTP connection failed:",

      error.message

    );

  }

}


/*
==================================================
TRANSACTION ID
==================================================
*/

function nextTransactionId() {

  const current =
    transactionId;


  transactionId++;


  if (
    transactionId >
    65535
  ) {

    transactionId =
      1;

  }


  return current;

}


/*
==================================================
MODBUS REQUEST
==================================================
*/

function buildReadRequest(
  transaction,
  register
) {

  const request =
    Buffer.alloc(12);


  /*
  TRANSACTION ID
  */

  request.writeUInt16BE(
    transaction,
    0
  );


  /*
  PROTOCOL ID
  */

  request.writeUInt16BE(
    0,
    2
  );


  /*
  LENGTH
  */

  request.writeUInt16BE(
    6,
    4
  );


  /*
  UNIT ID
  */

  request[6] =
    UNIT_ID;


  /*
  FUNCTION 03
  */

  request[7] =
    3;


  /*
  REGISTER
  */

  request.writeUInt16BE(
    register,
    8
  );


  /*
  QUANTITY
  */

  request.writeUInt16BE(
    1,
    10
  );


  return request;

}
/*
==================================================
READ MODBUS REGISTER
==================================================
*/

function readRegister(
  register
) {

  return new Promise(

    (
      resolve,
      reject
    ) => {


      const transaction =
        nextTransactionId();


      const socket =
        new net.Socket();


      let completed =
        false;


      let responseBuffer =
        Buffer.alloc(0);


      let connectTimer =
        null;


      let responseTimer =
        null;


      function fail(
        error
      ) {

        if (
          completed
        ) {

          return;

        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.destroy();


        reject(

          error instanceof Error

          ?

          error

          :

          new Error(
            String(error)
          )

        );

      }


      function succeed(
        value
      ) {

        if (
          completed
        ) {

          return;

        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.end();


        resolve(
          value
        );

      }


      connectTimer =

        setTimeout(

          () => {

            fail(

              new Error(

                `TCP connect timeout to ${BMS_HOST}:${BMS_PORT}`

              )

            );

          },

          7000

        );


      socket.setNoDelay(
        true
      );


      socket.once(

        "connect",

        () => {


          clearTimeout(
            connectTimer
          );


          responseTimer =

            setTimeout(

              () => {

                fail(

                  new Error(

                    `Modbus response timeout Unit ${UNIT_ID} Register ${register}`

                  )

                );

              },

              5000

            );


          socket.write(

            buildReadRequest(

              transaction,

              register

            )

          );

        }

      );


      socket.on(

        "data",

        chunk => {


          responseBuffer =

            Buffer.concat(

              [
                responseBuffer,
                chunk
              ]

            );


          if (
            responseBuffer.length <
            7
          ) {

            return;

          }


          const responseTransaction =

            responseBuffer
              .readUInt16BE(0);


          const protocolId =

            responseBuffer
              .readUInt16BE(2);


          const length =

            responseBuffer
              .readUInt16BE(4);


          const responseUnit =

            responseBuffer[6];


          if (
            length < 2 ||
            length > 254
          ) {

            return fail(

              new Error(

                `Invalid Modbus response length ${length}`

              )

            );

          }


          const completeLength =

            6 +
            length;


          if (
            responseBuffer.length <
            completeLength
          ) {

            return;

          }


          if (
            responseTransaction !==
            transaction
          ) {

            return fail(

              new Error(
                "Transaction ID mismatch"
              )

            );

          }


          if (
            protocolId !==
            0
          ) {

            return fail(

              new Error(
                "Protocol ID mismatch"
              )

            );

          }


          if (
            responseUnit !==
            UNIT_ID
          ) {

            return fail(

              new Error(
                "Unit ID mismatch"
              )

            );

          }


          const pdu =

            responseBuffer.subarray(

              7,

              completeLength

            );


          if (
            pdu.length <
            2
          ) {

            return fail(

              new Error(
                "Short Modbus response"
              )

            );

          }


          const functionCode =
            pdu[0];


          if (

            (
              functionCode &
              0x80
            ) !== 0

          ) {

            return fail(

              new Error(

                `Modbus exception ${pdu[1]}`

              )

            );

          }


          if (
            functionCode !==
            3
          ) {

            return fail(

              new Error(
                "Unexpected Modbus function"
              )

            );

          }


          if (

            pdu.length !==
            4

            ||

            pdu[1] !==
            2

          ) {

            return fail(

              new Error(
                "Unexpected FC03 response"
              )

            );

          }


          const value =

            pdu.readUInt16BE(
              2
            );


          succeed(
            value
          );

        }

      );


      socket.on(

        "error",

        error => {

          fail(

            new Error(

              `TCP/Modbus error: ${error.message}`

            )

          );

        }

      );


      socket.on(

        "close",

        () => {

          if (
            !completed
          ) {

            fail(

              new Error(
                "Connection closed before complete response"
              )

            );

          }

        }

      );


      socket.connect(

        BMS_PORT,

        BMS_HOST

      );

    }

  );

}



/*
==================================================
PLANKS FC03 MULTI-REGISTER READ
==================================================
*/
function readPlanksRegisterBlock(register, count) {
  return new Promise((resolve, reject) => {
    const transaction = nextTransactionId();
    const socket = new net.Socket();
    let completed = false;
    let responseBuffer = Buffer.alloc(0);
    let connectTimer = null;
    let responseTimer = null;

    function fail(error) {
      if (completed) return;
      completed = true;
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
      socket.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    }

    function succeed(value) {
      if (completed) return;
      completed = true;
      clearTimeout(connectTimer);
      clearTimeout(responseTimer);
      socket.end();
      resolve(value);
    }

    connectTimer = setTimeout(() => {
      fail(new Error(`TCP connect timeout to ${BMS_HOST}:${BMS_PORT}`));
    }, 7000);

    socket.setNoDelay(true);

    socket.once("connect", () => {
      clearTimeout(connectTimer);
      responseTimer = setTimeout(() => {
        fail(new Error(`Modbus response timeout Unit ${UNIT_ID} Register ${register} Count ${count}`));
      }, 5000);

      const request = Buffer.alloc(12);
      request.writeUInt16BE(transaction, 0);
      request.writeUInt16BE(0, 2);
      request.writeUInt16BE(6, 4);
      request[6] = UNIT_ID;
      request[7] = 3;
      request.writeUInt16BE(register, 8);
      request.writeUInt16BE(count, 10);
      socket.write(request);
    });

    socket.on("data", chunk => {
      responseBuffer = Buffer.concat([responseBuffer, chunk]);
      if (responseBuffer.length < 7) return;

      const responseTransaction = responseBuffer.readUInt16BE(0);
      const protocolId = responseBuffer.readUInt16BE(2);
      const length = responseBuffer.readUInt16BE(4);
      const responseUnit = responseBuffer[6];

      if (length < 2 || length > 254) {
        return fail(new Error(`Invalid Modbus response length ${length}`));
      }

      const completeLength = 6 + length;
      if (responseBuffer.length < completeLength) return;

      if (responseTransaction !== transaction) return fail(new Error("Transaction ID mismatch"));
      if (protocolId !== 0) return fail(new Error("Protocol ID mismatch"));
      if (responseUnit !== UNIT_ID) return fail(new Error("Unit ID mismatch"));

      const pdu = responseBuffer.subarray(7, completeLength);
      if (pdu.length < 2) return fail(new Error("Short Modbus response"));

      const functionCode = pdu[0];
      if ((functionCode & 0x80) !== 0) return fail(new Error(`Modbus exception ${pdu[1]}`));
      if (functionCode !== 3) return fail(new Error("Unexpected Modbus function"));

      const byteCount = count * 2;
      if (pdu.length !== 2 + byteCount || pdu[1] !== byteCount) {
        return fail(new Error(`Unexpected FC03 response for Register ${register} Count ${count}`));
      }

      succeed(pdu.subarray(2));
    });

    socket.on("error", error => {
      fail(new Error(`TCP/Modbus error: ${error.message}`));
    });

    socket.on("close", () => {
      if (!completed) fail(new Error("Connection closed before complete response"));
    });

    socket.connect(BMS_PORT, BMS_HOST);
  });
}

async function readPlanksConcrete32() {
  const words = await readPlanksRegisterBlock(7490, 2);
  const raw = words.readInt32BE(0);
  return { raw, rawWords: [words.readUInt16BE(2), words.readUInt16BE(0)], value: raw / 1000 };
}

let planksDiagnosticsInFlight;

function readPlanksBoilerDiagnostics() {
  if (planksDiagnosticsInFlight) return planksDiagnosticsInFlight;

  planksDiagnosticsInFlight = Promise.allSettled([
    readPlanksRegisterBlock(7484, 2),
    readRegister(7101),
    // Same VAR38–VAR44 address and scaling convention as Greenair Live diagnostics.
    readPlanksRegisterBlock(8166, 14)
  ]).then(([input, enable, variables]) => {
    const points = {
      IN1: input.status === "fulfilled" ? input.value.readInt32BE(0) / 1000 : null,
      OUT1: enable.status === "fulfilled" ? enable.value : null
    };

    for (let number = 38; number <= 44; number++) {
      points[`VAR${number}`] = variables.status === "fulfilled"
        ? variables.value.readInt32BE((number - 38) * 4) / 1000
        : null;
    }

    const available = Object.values(points).filter(Number.isFinite).length;
    return { points, available, timestamp: new Date().toISOString() };
  }).finally(() => {
    planksDiagnosticsInFlight = undefined;
  });

  return planksDiagnosticsInFlight;
}

/*
==================================================
MODBUS FC06 - WRITE SINGLE HOLDING REGISTER
==================================================
*/

function buildWriteSingleRequest(
  transaction,
  register,
  value
) {

  const request =
    Buffer.alloc(12);


  request.writeUInt16BE(
    transaction,
    0
  );


  request.writeUInt16BE(
    0,
    2
  );


  request.writeUInt16BE(
    6,
    4
  );


  request[6] =
    UNIT_ID;


  request[7] =
    6;


  request.writeUInt16BE(
    register,
    8
  );


  request.writeUInt16BE(
    value,
    10
  );


  return request;

}


function writeSingleRegister(
  register,
  value
) {

  return new Promise(

    (
      resolve,
      reject
    ) => {


      const transaction =
        nextTransactionId();


      const socket =
        new net.Socket();


      let completed =
        false;


      let responseBuffer =
        Buffer.alloc(0);


      let connectTimer =
        null;


      let responseTimer =
        null;


      function fail(
        error
      ) {

        if (
          completed
        ) {
          return;
        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.destroy();


        reject(
          error instanceof Error
          ?
          error
          :
          new Error(
            String(error)
          )
        );

      }


      function succeed() {

        if (
          completed
        ) {
          return;
        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.end();


        resolve(
          true
        );

      }


      connectTimer =
        setTimeout(
          () => {
            fail(
              new Error(
                `TCP connect timeout to ${BMS_HOST}:${BMS_PORT}`
              )
            );
          },
          7000
        );


      socket.setNoDelay(
        true
      );


      socket.once(

        "connect",

        () => {


          clearTimeout(
            connectTimer
          );


          responseTimer =
            setTimeout(
              () => {
                fail(
                  new Error(
                    `Modbus write timeout Unit ${UNIT_ID} Register ${register}`
                  )
                );
              },
              5000
            );


          socket.write(
            buildWriteSingleRequest(
              transaction,
              register,
              value
            )
          );

        }

      );


      socket.on(

        "data",

        chunk => {


          responseBuffer =
            Buffer.concat(
              [
                responseBuffer,
                chunk
              ]
            );


          if (
            responseBuffer.length <
            12
          ) {
            return;
          }


          const responseTransaction =
            responseBuffer.readUInt16BE(0);


          const protocolId =
            responseBuffer.readUInt16BE(2);


          const length =
            responseBuffer.readUInt16BE(4);


          const responseUnit =
            responseBuffer[6];


          if (
            responseTransaction !==
            transaction
          ) {
            return fail(
              new Error(
                "Transaction ID mismatch"
              )
            );
          }


          if (
            protocolId !==
            0
          ) {
            return fail(
              new Error(
                "Protocol ID mismatch"
              )
            );
          }


          if (
            responseUnit !==
            UNIT_ID
          ) {
            return fail(
              new Error(
                "Unit ID mismatch"
              )
            );
          }


          if (
            length !==
            6
          ) {
            return fail(
              new Error(
                `Unexpected FC06 response length ${length}`
              )
            );
          }


          const functionCode =
            responseBuffer[7];


          if (
            (
              functionCode &
              0x80
            ) !==
            0
          ) {
            return fail(
              new Error(
                `Modbus exception ${responseBuffer[8]}`
              )
            );
          }


          if (
            functionCode !==
            6
          ) {
            return fail(
              new Error(
                "Unexpected Modbus write function"
              )
            );
          }


          const echoedRegister =
            responseBuffer.readUInt16BE(8);


          const echoedValue =
            responseBuffer.readUInt16BE(10);


          if (
            echoedRegister !==
            register
            ||
            echoedValue !==
            value
          ) {
            return fail(
              new Error(
                "FC06 write verification echo mismatch"
              )
            );
          }


          succeed();

        }

      );


      socket.on(
        "error",
        error => {
          fail(
            new Error(
              `TCP/Modbus write error: ${error.message}`
            )
          );
        }
      );


      socket.on(
        "close",
        () => {
          if (
            !completed
          ) {
            fail(
              new Error(
                "Connection closed before complete write response"
              )
            );
          }
        }
      );


      socket.connect(
        BMS_PORT,
        BMS_HOST
      );

    }

  );

}


async function readPlanksControlState() {

  const result = {};


  for (
    const [
      id,
      point
    ]
    of Object.entries(
      PLANKS_WRITE_POINTS
    )
  ) {

    const raw =
      await readRegister(
        point.register
      );


    result[id] = {
      name:
        point.name,
      register:
        point.register,
      value:
        raw
    };

  }


  return result;

}



/*
==================================================
T-BEAMS MODBUS FC03 READER
SEPARATE TCP PORT / UNIT ID
==================================================
*/

function nextTBeamsTransactionId() {

  const current =
    tBeamsTransactionId;


  tBeamsTransactionId++;


  if (
    tBeamsTransactionId >
    65535
  ) {

    tBeamsTransactionId =
      1;

  }


  return current;

}


function buildReadRequestFor(
  transaction,
  unitId,
  register
) {

  const request =
    Buffer.alloc(12);


  request.writeUInt16BE(
    transaction,
    0
  );


  request.writeUInt16BE(
    0,
    2
  );


  request.writeUInt16BE(
    6,
    4
  );


  request[6] =
    unitId & 0xff;


  request[7] =
    3;


  request.writeUInt16BE(
    register,
    8
  );


  request.writeUInt16BE(
    1,
    10
  );


  return request;

}


function readRegisterFrom(
  host,
  port,
  unitId,
  register
) {

  return new Promise(
    (
      resolve,
      reject
    ) => {

      const transaction =
        nextTBeamsTransactionId();


      const socket =
        new net.Socket();


      let completed =
        false;


      let responseBuffer =
        Buffer.alloc(0);


      let connectTimer =
        null;


      let responseTimer =
        null;


      function fail(
        error
      ) {

        if (
          completed
        ) {
          return;
        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.destroy();


        reject(
          error instanceof Error
          ?
          error
          :
          new Error(
            String(error)
          )
        );

      }


      function succeed(
        value
      ) {

        if (
          completed
        ) {
          return;
        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.end();


        resolve(
          value
        );

      }


      connectTimer =
        setTimeout(
          () => {
            fail(
              new Error(
                `TCP connect timeout to ${host}:${port}`
              )
            );
          },
          7000
        );


      socket.setNoDelay(
        true
      );


      socket.once(
        "connect",
        () => {

          clearTimeout(
            connectTimer
          );


          responseTimer =
            setTimeout(
              () => {
                fail(
                  new Error(
                    `Modbus response timeout Unit ${unitId} Register ${register}`
                  )
                );
              },
              5000
            );


          socket.write(
            buildReadRequestFor(
              transaction,
              unitId,
              register
            )
          );

        }
      );


      socket.on(
        "data",
        chunk => {

          responseBuffer =
            Buffer.concat(
              [
                responseBuffer,
                chunk
              ]
            );


          if (
            responseBuffer.length <
            9
          ) {
            return;
          }


          const mbapLength =
            responseBuffer.readUInt16BE(4);


          const totalLength =
            6 +
            mbapLength;


          if (
            responseBuffer.length <
            totalLength
          ) {
            return;
          }


          const responseTransaction =
            responseBuffer.readUInt16BE(0);


          const protocolId =
            responseBuffer.readUInt16BE(2);


          const responseUnit =
            responseBuffer[6];


          const functionCode =
            responseBuffer[7];


          if (
            responseTransaction !==
            transaction
          ) {
            return fail(
              new Error(
                "Transaction ID mismatch"
              )
            );
          }


          if (
            protocolId !==
            0
          ) {
            return fail(
              new Error(
                "Protocol ID mismatch"
              )
            );
          }


          if (
            responseUnit !==
            unitId
          ) {
            return fail(
              new Error(
                `Unit ID mismatch: expected ${unitId}, got ${responseUnit}`
              )
            );
          }


          if (
            (
              functionCode &
              0x80
            ) !==
            0
          ) {
            return fail(
              new Error(
                `Modbus exception ${responseBuffer[8]}`
              )
            );
          }


          if (
            functionCode !==
            3
          ) {
            return fail(
              new Error(
                `Unexpected Modbus function ${functionCode}`
              )
            );
          }


          const byteCount =
            responseBuffer[8];


          if (
            byteCount <
            2
            ||
            responseBuffer.length <
            11
          ) {
            return fail(
              new Error(
                "Short Modbus register response"
              )
            );
          }


          succeed(
            responseBuffer.readUInt16BE(9)
          );

        }
      );


      socket.on(
        "error",
        error => {
          fail(
            new Error(
              `TCP/Modbus read error: ${error.message}`
            )
          );
        }
      );


      socket.on(
        "close",
        () => {
          if (
            !completed
          ) {
            fail(
              new Error(
                "Connection closed before complete Modbus response"
              )
            );
          }
        }
      );


      socket.connect(
        port,
        host
      );

    }
  );

}


/*
==================================================
EMAIL ALARM SYSTEM
==================================================
*/

function isValidAlarmEmail(
  email
) {

  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    .test(
      String(email || "")
        .trim()
    );

}


async function getEmailAlarmRecipients(
  system = null
) {

  if (
    !db
  ) {
    return [];
  }


  let where =
    "WHERE enabled = TRUE";


  if (
    system ===
    "planks"
  ) {
    where +=
      " AND planks_alarms = TRUE";
  }


  if (
    system ===
    "tbeams"
  ) {
    where +=
      " AND tbeams_alarms = TRUE";
  }


  const result =
    await db.query(
      `
      SELECT
        id,
        name,
        email,
        planks_alarms,
        tbeams_alarms,
        enabled,
        created_at,
        updated_at
      FROM email_alarm_recipients
      ${where}
      ORDER BY lower(name), lower(email)
      `
    );


  return result.rows;

}


async function listAllEmailAlarmRecipients() {

  if (
    !db
  ) {
    return [];
  }


  const result =
    await db.query(`
      SELECT
        id,
        name,
        email,
        planks_alarms,
        tbeams_alarms,
        enabled,
        created_at,
        updated_at
      FROM email_alarm_recipients
      ORDER BY lower(name), lower(email)
    `);


  return result.rows;

}


async function logEmailAlarmEvent(
  point,
  eventType,
  rawValue,
  recipients,
  success,
  error = null
) {

  if (
    !db
  ) {
    return;
  }


  try {

    await db.query(
      `
      INSERT INTO email_alarm_events (
        alarm_key,
        system_key,
        alarm_name,
        unit_id,
        register,
        raw_value,
        event_type,
        recipients,
        sent_count,
        success,
        error
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11
      )
      `,
      [
        point.key,
        point.system,
        point.alarmName,
        point.unitId,
        point.register,
        rawValue,
        eventType,
        recipients,
        success
          ? recipients.length
          : 0,
        success,
        error
      ]
    );

  }


  catch (
    logError
  ) {

    console.error(
      "Alarm event log failed:",
      logError.message
    );

  }

}


async function sendEmailAlarmNotification(
  point,
  active,
  rawValue
) {

  const recipients =
    await getEmailAlarmRecipients(
      point.system
    );


  const addresses =
    [
      ...new Set(
        recipients
          .map(
            row =>
              String(
                row.email || ""
              )
                .trim()
                .toLowerCase()
          )
          .filter(Boolean)
      )
    ];


  if (
    addresses.length ===
    0
  ) {

    return {
      ok: false,
      retry: true,
      error:
        `No enabled ${point.systemName} alarm recipients are configured`,
      recipients: []
    };

  }


  if (
    !emailTransporter
  ) {

    return {
      ok: false,
      retry: true,
      error:
        "Email is not configured. Set EMAIL_USER and EMAIL_APP_PASSWORD in Render.",
      recipients:
        addresses
    };

  }


  const eventType =
    active
    ? "ALARM"
    : "CLEARED";


  const occurredAt =
    new Date();


  const occurredText =
    formatAdelaideDateTime(
      occurredAt
    );


  const subject =
    active
    ? `BIANCO PRECAST ALARM - ${point.systemName} - ${point.alarmName}`
    : `BIANCO PRECAST CLEARED - ${point.systemName} - ${point.alarmName}`;


  const stateText =
    active
    ? "ACTIVE"
    : "CLEARED / NORMAL";


  const text =
`BIANCO PRECAST - GREENAIR ALARM SYSTEM

${eventType}: ${point.alarmName}
System: ${point.systemName}
State: ${stateText}
Panel / Unit ID: ${point.unitId}
Register: ${point.register}
Register value: ${rawValue}
Time: ${occurredText}

${active
  ? "Please investigate this alarm."
  : "This alarm has returned to normal."}

Greenair Controls`;


  const headingColour =
    active
    ? "#b71c1c"
    : "#1b5e20";


  const html =
`<!doctype html>
<html>
<body style="font-family:Arial,Helvetica,sans-serif;background:#f5f5f5;padding:20px;color:#222">
  <div style="max-width:680px;margin:auto;background:#fff;border:1px solid #ddd;border-radius:8px;overflow:hidden">
    <div style="padding:16px 20px;background:${headingColour};color:#fff;font-size:20px;font-weight:800">
      ${eventType}: ${point.alarmName}
    </div>
    <div style="padding:20px">
      <div style="font-size:18px;font-weight:800;margin-bottom:14px">BIANCO PRECAST — ${point.systemName}</div>
      <table style="border-collapse:collapse;width:100%;font-size:14px">
        <tr><td style="padding:7px;border-bottom:1px solid #eee;font-weight:700">State</td><td style="padding:7px;border-bottom:1px solid #eee">${stateText}</td></tr>
        <tr><td style="padding:7px;border-bottom:1px solid #eee;font-weight:700">Panel / Unit ID</td><td style="padding:7px;border-bottom:1px solid #eee">${point.unitId}</td></tr>
        <tr><td style="padding:7px;border-bottom:1px solid #eee;font-weight:700">Register</td><td style="padding:7px;border-bottom:1px solid #eee">${point.register}</td></tr>
        <tr><td style="padding:7px;border-bottom:1px solid #eee;font-weight:700">Register value</td><td style="padding:7px;border-bottom:1px solid #eee">${rawValue}</td></tr>
        <tr><td style="padding:7px;font-weight:700">Time</td><td style="padding:7px">${occurredText}</td></tr>
      </table>
      <p style="margin-top:18px">${active
        ? "Please investigate this alarm."
        : "This alarm has returned to normal."}</p>
      <p style="margin-top:24px;color:#666;font-size:12px">Greenair Controls — Automatic alarm notification</p>
    </div>
  </div>
</body>
</html>`;


  try {

    await emailTransporter.sendMail({
      from:
        `Greenair Alarm System <${EMAIL_USER}>`,
      to:
        EMAIL_USER,
      bcc:
        addresses,
      subject,
      text,
      html
    });


    emailConnected =
      true;


    lastEmailError =
      null;


    await logEmailAlarmEvent(
      point,
      eventType,
      rawValue,
      addresses,
      true,
      null
    );


    console.log(
      `${eventType} email sent:`,
      point.systemName,
      point.alarmName,
      "to",
      addresses.length,
      "recipient(s)"
    );


    return {
      ok: true,
      retry: false,
      recipients:
        addresses
    };

  }


  catch (
    error
  ) {

    emailConnected =
      false;


    lastEmailError =
      error.message;


    await logEmailAlarmEvent(
      point,
      eventType,
      rawValue,
      addresses,
      false,
      error.message
    );


    console.error(
      "Alarm email failed:",
      point.systemName,
      point.alarmName,
      error.message
    );


    return {
      ok: false,
      retry: true,
      error:
        error.message,
      recipients:
        addresses
    };

  }

}


async function processEmailAlarmPoint(
  point
) {

  const rawValue =
    await readRegisterFrom(
      point.host,
      point.port,
      point.unitId,
      point.register
    );


  const active =
    rawValue ===
    point.activeValue;


  const existingResult =
    await db.query(
      `
      SELECT
        active,
        notified_active,
        last_notification_attempt_at
      FROM email_alarm_states
      WHERE alarm_key = $1
      LIMIT 1
      `,
      [
        point.key
      ]
    );


  if (
    existingResult.rowCount ===
    0
  ) {

    await db.query(
      `
      INSERT INTO email_alarm_states (
        alarm_key,
        system_key,
        system_name,
        alarm_name,
        host,
        port,
        unit_id,
        register,
        active_value,
        raw_value,
        active,
        notified_active,
        last_changed_at,
        updated_at
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,NOW(),NOW()
      )
      `,
      [
        point.key,
        point.system,
        point.systemName,
        point.alarmName,
        point.host,
        point.port,
        point.unitId,
        point.register,
        point.activeValue,
        rawValue,
        active
      ]
    );

  }


  else {

    const previousActive =
      Boolean(
        existingResult.rows[0]
          .active
      );


    await db.query(
      `
      UPDATE email_alarm_states
      SET
        raw_value = $2,
        active = $3,
        last_changed_at =
          CASE
            WHEN active IS DISTINCT FROM $3
            THEN NOW()
            ELSE last_changed_at
          END,
        updated_at = NOW()
      WHERE alarm_key = $1
      `,
      [
        point.key,
        rawValue,
        active
      ]
    );


    if (
      previousActive !==
      active
    ) {

      console.log(
        "Alarm state changed:",
        point.systemName,
        point.alarmName,
        active
          ? "ACTIVE"
          : "CLEARED",
        `value=${rawValue}`
      );

    }

  }


  const stateResult =
    await db.query(
      `
      SELECT
        active,
        notified_active,
        last_notification_attempt_at
      FROM email_alarm_states
      WHERE alarm_key = $1
      LIMIT 1
      `,
      [
        point.key
      ]
    );


  if (
    stateResult.rowCount ===
    0
  ) {
    return;
  }


  const state =
    stateResult.rows[0];


  const notifiedActive =
    Boolean(
      state.notified_active
    );


  if (
    notifiedActive ===
    active
  ) {
    return;
  }


  const lastAttempt =
    state.last_notification_attempt_at
    ? new Date(
        state.last_notification_attempt_at
      ).getTime()
    : 0;


  if (
    lastAttempt
    &&
    Date.now() -
      lastAttempt <
      ALARM_NOTIFY_RETRY_MS
  ) {
    return;
  }


  await db.query(
    `
    UPDATE email_alarm_states
    SET
      last_notification_attempt_at = NOW(),
      updated_at = NOW()
    WHERE alarm_key = $1
    `,
    [
      point.key
    ]
  );


  const notification =
    await sendEmailAlarmNotification(
      point,
      active,
      rawValue
    );


  if (
    notification.ok
  ) {

    await db.query(
      `
      UPDATE email_alarm_states
      SET
        notified_active = $2,
        last_email_at = NOW(),
        updated_at = NOW()
      WHERE alarm_key = $1
      `,
      [
        point.key,
        active
      ]
    );

  }

}


async function pollEmailAlarms() {

  if (
    alarmPolling
  ) {
    return;
  }


  if (
    !db
  ) {

    alarmLastError =
      "DATABASE_URL is not configured";

    return;

  }


  alarmPolling =
    true;


  try {

    alarmLastError =
      null;


    for (
      const point
      of EMAIL_ALARM_POINTS
    ) {

      try {

        await processEmailAlarmPoint(
          point
        );

      }


      catch (
        pointError
      ) {

        console.error(
          "Alarm register read failed:",
          point.systemName,
          point.alarmName,
          `Unit ${point.unitId}`,
          `Register ${point.register}`,
          pointError.message
        );


        alarmLastError =
          `${point.systemName} ${point.alarmName}: ${pointError.message}`;

      }

    }


    alarmLastPollAt =
      new Date();


  }


  catch (
    error
  ) {

    alarmLastError =
      error.message;


    console.error(
      "Email alarm poll failed:",
      error.message
    );

  }


  finally {

    alarmPolling =
      false;

  }

}


async function emailAlarmRecipientsApi(
  request,
  response
) {

  const master =
    await requireMasterUser(
      request,
      response
    );


  if (
    !master
  ) {
    return;
  }


  if (
    !db
  ) {

    return sendJson(
      response,
      {
        ok: false,
        error:
          "DATABASE_URL is not configured"
      },
      503
    );

  }


  if (
    request.method ===
    "GET"
  ) {

    const recipients =
      await listAllEmailAlarmRecipients();


    return sendJson(
      response,
      {
        ok: true,
        recipients
      }
    );

  }


  if (
    request.method !==
    "POST"
  ) {

    return sendJson(
      response,
      {
        ok: false,
        error:
          "Method not allowed"
      },
      405
    );

  }


  try {

    const body =
      await readJsonBody(
        request,
        131072
      );


    const source =
      Array.isArray(
        body.recipients
      )
      ? body.recipients
      : [];


    if (
      source.length >
      100
    ) {

      return sendJson(
        response,
        {
          ok: false,
          error:
            "Maximum 100 email recipients"
        },
        400
      );

    }


    const recipients =
      [];


    const seen =
      new Set();


    for (
      const item
      of source
    ) {

      const name =
        String(
          item.name || ""
        )
          .trim()
          .slice(0, 120);


      const email =
        String(
          item.email || ""
        )
          .trim()
          .toLowerCase();


      if (
        !name
        &&
        !email
      ) {
        continue;
      }


      if (
        !isValidAlarmEmail(
          email
        )
      ) {

        return sendJson(
          response,
          {
            ok: false,
            error:
              `Invalid email address: ${email || "blank email"}`
          },
          400
        );

      }


      if (
        seen.has(
          email
        )
      ) {

        return sendJson(
          response,
          {
            ok: false,
            error:
              `Duplicate email address: ${email}`
          },
          400
        );

      }


      seen.add(
        email
      );


      recipients.push({
        name,
        email,
        planksAlarms:
          Boolean(
            item.planksAlarms
          ),
        tbeamsAlarms:
          Boolean(
            item.tbeamsAlarms
          ),
        enabled:
          Boolean(
            item.enabled
          )
      });

    }


    const client =
      await db.connect();


    try {

      await client.query(
        "BEGIN"
      );


      await client.query(`
        DELETE FROM email_alarm_recipients
      `);


      for (
        const recipient
        of recipients
      ) {

        await client.query(
          `
          INSERT INTO email_alarm_recipients (
            name,
            email,
            planks_alarms,
            tbeams_alarms,
            enabled,
            updated_at
          )
          VALUES ($1,$2,$3,$4,$5,NOW())
          `,
          [
            recipient.name,
            recipient.email,
            recipient.planksAlarms,
            recipient.tbeamsAlarms,
            recipient.enabled
          ]
        );

      }


      await client.query(
        "COMMIT"
      );

    }


    catch (
      error
    ) {

      await client.query(
        "ROLLBACK"
      );

      throw error;

    }


    finally {

      client.release();

    }


    console.log(
      "Email alarm recipients saved:",
      recipients.length,
      "by",
      master.username
    );


    const saved =
      await listAllEmailAlarmRecipients();


    return sendJson(
      response,
      {
        ok: true,
        recipients:
          saved
      }
    );

  }


  catch (
    error
  ) {

    return sendJson(
      response,
      {
        ok: false,
        error:
          error.message
      },
      500
    );

  }

}


async function emailAlarmStatusApi(
  request,
  response
) {

  const master =
    await requireMasterUser(
      request,
      response
    );


  if (
    !master
  ) {
    return;
  }


  let states =
    [];


  let recipientCount =
    0;


  if (
    db
  ) {

    try {

      const stateResult =
        await db.query(`
          SELECT
            alarm_key,
            system_key,
            system_name,
            alarm_name,
            unit_id,
            register,
            active_value,
            raw_value,
            active,
            notified_active,
            last_changed_at,
            last_email_at,
            updated_at
          FROM email_alarm_states
          ORDER BY system_key, alarm_name
        `);


      states =
        stateResult.rows;


      const countResult =
        await db.query(`
          SELECT COUNT(*)::int AS count
          FROM email_alarm_recipients
          WHERE enabled = TRUE
        `);


      recipientCount =
        Number(
          countResult.rows[0]
            .count || 0
        );

    }


    catch (
      error
    ) {

      alarmLastError =
        error.message;

    }

  }


  const stateByKey =
    new Map(
      states.map(
        row => [
          row.alarm_key,
          row
        ]
      )
    );


  const alarms =
    EMAIL_ALARM_POINTS.map(
      point => {

        const state =
          stateByKey.get(
            point.key
          );


        return {
          key:
            point.key,
          system:
            point.system,
          systemName:
            point.systemName,
          alarmName:
            point.alarmName,
          unitId:
            point.unitId,
          register:
            point.register,
          activeValue:
            point.activeValue,
          rawValue:
            state
            ? state.raw_value
            : null,
          active:
            state
            ? Boolean(
                state.active
              )
            : null,
          notified:
            state
            ? Boolean(
                state.notified_active
              ) ===
              Boolean(
                state.active
              )
            : false,
          lastChangedAt:
            state
            ? state.last_changed_at
            : null,
          lastEmailAt:
            state
            ? state.last_email_at
            : null,
          updatedAt:
            state
            ? state.updated_at
            : null
        };

      }
    );


  return sendJson(
    response,
    {
      ok: true,
      databaseConfigured:
        Boolean(db),
      emailConfigured,
      emailConnected,
      emailUser:
        EMAIL_USER
        ? EMAIL_USER
        : null,
      recipientCount,
      pollMs:
        ALARM_POLL_MS,
      lastPollAt:
        alarmLastPollAt,
      lastError:
        alarmLastError,
      emailError:
        lastEmailError,
      alarms
    }
  );

}


async function emailAlarmTestApi(
  request,
  response
) {

  const master =
    await requireMasterUser(
      request,
      response
    );


  if (
    !master
  ) {
    return;
  }


  if (
    !emailTransporter
  ) {

    return sendJson(
      response,
      {
        ok: false,
        error:
          "Email is not configured. Set EMAIL_USER and EMAIL_APP_PASSWORD in Render."
      },
      503
    );

  }


  try {

    const recipients =
      await getEmailAlarmRecipients();


    const addresses =
      [
        ...new Set(
          recipients
            .map(
              row =>
                String(
                  row.email || ""
                )
                  .trim()
                  .toLowerCase()
            )
            .filter(Boolean)
        )
      ];


    if (
      addresses.length ===
      0
    ) {

      return sendJson(
        response,
        {
          ok: false,
          error:
            "Save at least one enabled email recipient first"
        },
        400
      );

    }


    const nowText =
      formatAdelaideDateTime(
        new Date()
      );


    await emailTransporter.sendMail({
      from:
        `Greenair Alarm System <${EMAIL_USER}>`,
      to:
        EMAIL_USER,
      bcc:
        addresses,
      subject:
        "Greenair Alarm System - Test Email",
      text:
`BIANCO PRECAST - GREENAIR ALARM SYSTEM

This is a test email from the Email Alarm Register.

Time: ${nowText}
Recipients: ${addresses.length}

If you received this message, the Greenair alarm email sender is working.`,
      html:
`<div style="font-family:Arial,Helvetica,sans-serif;max-width:650px;margin:auto">
  <h2 style="color:#1b5e20">Greenair Alarm System — Test Email</h2>
  <p>This is a test email from the Bianco Precast Email Alarm Register.</p>
  <p><strong>Time:</strong> ${nowText}</p>
  <p>If you received this message, the Greenair alarm email sender is working.</p>
</div>`
    });


    emailConnected =
      true;


    lastEmailError =
      null;


    console.log(
      "Alarm test email sent to",
      addresses.length,
      "recipient(s) by",
      master.username
    );


    return sendJson(
      response,
      {
        ok: true,
        message:
          "Test email sent",
        recipientCount:
          addresses.length
      }
    );

  }


  catch (
    error
  ) {

    emailConnected =
      false;


    lastEmailError =
      error.message;


    return sendJson(
      response,
      {
        ok: false,
        error:
          error.message
      },
      502
    );

  }

}


/*
==================================================
GENERIC MODBUS FC06 WRITER
USED BY T-BEAMS PORT 505 / UNIT 68
==================================================
*/

function buildWriteSingleRequestFor(
  transaction,
  unitId,
  register,
  value
) {

  const request =
    Buffer.alloc(12);


  request.writeUInt16BE(
    transaction,
    0
  );


  request.writeUInt16BE(
    0,
    2
  );


  request.writeUInt16BE(
    6,
    4
  );


  request[6] =
    unitId & 0xff;


  request[7] =
    6;


  request.writeUInt16BE(
    register,
    8
  );


  request.writeUInt16BE(
    value,
    10
  );


  return request;

}


function writeSingleRegisterTo(
  host,
  port,
  unitId,
  register,
  value
) {

  return new Promise(
    (
      resolve,
      reject
    ) => {

      const transaction =
        nextTBeamsTransactionId();


      const socket =
        new net.Socket();


      let completed =
        false;


      let responseBuffer =
        Buffer.alloc(0);


      let connectTimer =
        null;


      let responseTimer =
        null;


      function fail(
        error
      ) {

        if (
          completed
        ) {
          return;
        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.destroy();


        reject(
          error instanceof Error
          ?
          error
          :
          new Error(
            String(error)
          )
        );

      }


      function succeed() {

        if (
          completed
        ) {
          return;
        }


        completed =
          true;


        clearTimeout(
          connectTimer
        );


        clearTimeout(
          responseTimer
        );


        socket.end();


        resolve(
          true
        );

      }


      connectTimer =
        setTimeout(
          () => {
            fail(
              new Error(
                `TCP connect timeout to ${host}:${port}`
              )
            );
          },
          7000
        );


      socket.setNoDelay(
        true
      );


      socket.once(
        "connect",
        () => {

          clearTimeout(
            connectTimer
          );


          responseTimer =
            setTimeout(
              () => {
                fail(
                  new Error(
                    `Modbus write response timeout Unit ${unitId} Register ${register}`
                  )
                );
              },
              5000
            );


          socket.write(
            buildWriteSingleRequestFor(
              transaction,
              unitId,
              register,
              value
            )
          );

        }
      );


      socket.on(
        "data",
        chunk => {

          responseBuffer =
            Buffer.concat(
              [
                responseBuffer,
                chunk
              ]
            );


          if (
            responseBuffer.length <
            12
          ) {
            return;
          }


          const responseTransaction =
            responseBuffer.readUInt16BE(0);


          const protocolId =
            responseBuffer.readUInt16BE(2);


          const responseUnit =
            responseBuffer[6];


          const functionCode =
            responseBuffer[7];


          if (
            responseTransaction !==
            transaction
          ) {
            return fail(
              new Error(
                "Transaction ID mismatch"
              )
            );
          }


          if (
            protocolId !==
            0
          ) {
            return fail(
              new Error(
                "Protocol ID mismatch"
              )
            );
          }


          if (
            responseUnit !==
            unitId
          ) {
            return fail(
              new Error(
                `Unit ID mismatch: expected ${unitId}, got ${responseUnit}`
              )
            );
          }


          if (
            (
              functionCode &
              0x80
            ) !==
            0
          ) {
            return fail(
              new Error(
                `Modbus exception ${responseBuffer[8]}`
              )
            );
          }


          if (
            functionCode !==
            6
          ) {
            return fail(
              new Error(
                `Unexpected Modbus function ${functionCode}`
              )
            );
          }


          const echoedRegister =
            responseBuffer.readUInt16BE(8);


          const echoedValue =
            responseBuffer.readUInt16BE(10);


          if (
            echoedRegister !==
            register
            ||
            echoedValue !==
            value
          ) {
            return fail(
              new Error(
                `Modbus FC06 echo mismatch on register ${register}`
              )
            );
          }


          succeed();

        }
      );


      socket.on(
        "error",
        error => {
          fail(
            new Error(
              `TCP/Modbus write error: ${error.message}`
            )
          );
        }
      );


      socket.on(
        "close",
        () => {
          if (
            !completed
          ) {
            fail(
              new Error(
                "Connection closed before complete Modbus write response"
              )
            );
          }
        }
      );


      socket.connect(
        port,
        host
      );

    }
  );

}


function readTBeamsRegister(register) {
  return readRegisterFrom(T_BEAMS_HOST, T_BEAMS_PORT, T_BEAMS_UNIT_ID, register);
}

async function readTBeamsControlState() {

  const result = {};


  for (
    const [
      id,
      point
    ]
    of Object.entries(
      T_BEAMS_WRITE_POINTS
    )
  ) {

    const raw = await readTBeamsRegister(point.register);


    result[id] = {
      name:
        point.name,
      register:
        point.register,
      value:
        raw
    };

  }


  return result;

}


function signed16Value(
  raw
) {

  return raw >=
    0x8000
    ?
    raw -
    0x10000
    :
    raw;

}


function scaleTBeamsValue(
  point,
  raw
) {

  if (
    point.kind ===
    "signedAnalog"
  ) {

    return (
      signed16Value(
        raw
      )
      /
      1000
    );

  }


  return (
    raw /
    1000
  );

}


function broadcastTBeams(
  state
) {

  const message =
    `event: state\ndata: ${JSON.stringify(state)}\n\n`;


  for (
    const client
    of tBeamsStreamClients
  ) {

    try {

      client.write(
        message
      );

    }


    catch {

      tBeamsStreamClients.delete(
        client
      );

    }

  }

}


async function pollTBeams() {

  if (
    tBeamsPolling
  ) {
    return;
  }


  tBeamsPolling =
    true;


  try {

    const results =
      [];


    for (
      const point
      of T_BEAMS_POINTS
    ) {

      // All T-Beams temperatures, including Ambient, use the same signed
      // 32-bit HIGH/LOW register format and are scaled by 1000.
      // HIGH/sign word first, LOW word second, scaled by 1000.
      const highWord =
        await readRegisterFrom(
          T_BEAMS_HOST,
          T_BEAMS_PORT,
          T_BEAMS_UNIT_ID,
          point.highRegister
        );

      const lowWord =
        await readRegisterFrom(
          T_BEAMS_HOST,
          T_BEAMS_PORT,
          T_BEAMS_UNIT_ID,
          point.register
        );

      const unsigned32 =
        Number(highWord) * 65536 + Number(lowWord);

      const raw =
        unsigned32 >= 0x80000000
        ? unsigned32 - 0x100000000
        : unsigned32;

      const decodedValue =
        raw / 1000;

      const valid =
        Number.isFinite(decodedValue) &&
        decodedValue >= -50 &&
        decodedValue <= 150;

      results.push({
        ...point,
        raw,
        rawWords: [highWord, lowWord],
        value: valid ? decodedValue : null,
        valid
      });

    }



    tBeamsLatest = {
      ok: true,
      status: "online",
      error: null,
      host: T_BEAMS_HOST,
      port: T_BEAMS_PORT,
      unitId: T_BEAMS_UNIT_ID,
      function: 3,
      results,
      timestamp:
        new Date()
          .toISOString()
    };

  }


  catch (
    error
  ) {

    tBeamsLatest = {
      ...tBeamsLatest,
      ok: false,
      status: "offline",
      error:
        error.message,
      timestamp:
        new Date()
          .toISOString()
    };

  }


  finally {

    tBeamsPolling =
      false;


    broadcastTBeams(
      tBeamsLatest
    );

  }

}


function getTBeamsLatestValue(
  id
) {

  if (
    !tBeamsLatest.ok
  ) {
    return null;
  }


  const result =
    tBeamsLatest.results.find(
      point =>
        point.id === id
    );


  if (
    !result
  ) {
    return null;
  }


  const value =
    Number(
      result.value
    );


  /*
  Reject impossible T-Beams temperatures before they can enter
  live history or PostgreSQL. A torn 32-bit HIGH/LOW Modbus read
  can briefly decode as hundreds of thousands of degrees.
  */
  if (
    !Number.isFinite(value) ||
    value < -50 ||
    value > 150
  ) {
    return null;
  }


  return value;

}


function saveTBeamsLiveSample() {

  if (
    !tBeamsLatest.ok
  ) {
    return;
  }


  const sample = {
    timestamp:
      new Date()
        .toISOString(),
    in1:
      getTBeamsLatestValue(
        "in1"
      ),
    in2:
      getTBeamsLatestValue(
        "in2"
      ),
    ambient:
      getTBeamsLatestValue(
        "ambient"
      ),
    in4:
      getTBeamsLatestValue(
        "in4"
      ),
    in5:
      getTBeamsLatestValue(
        "in5"
      ),
    diff:
      null
  };


  if (
    sample.ambient !== null &&
    sample.in4 !== null
  ) {
    sample.diff =
      Number(
        (
          sample.in4 -
          sample.ambient
        ).toFixed(3)
      );
  }


  if (
    Object.values(
      sample
    )
      .slice(1)
      .some(
        value =>
          value === null
      )
  ) {
    return;
  }


  tBeamsLiveHistory.push(
    sample
  );


  if (
    tBeamsLiveHistory.length >
    MAX_LIVE_SAMPLES
  ) {

    tBeamsLiveHistory =
      tBeamsLiveHistory.slice(
        -MAX_LIVE_SAMPLES
      );

  }

}


/*
==================================================
SIGNED 16 BIT
==================================================
*/

function signed16(
  raw
) {

  if (
    raw >=
    32768
  ) {

    return raw -
      65536;

  }


  return raw;

}


/*
==================================================
SCALE VALUE
==================================================
*/

function scaleValue(
  point,
  raw
) {

  if (
    point.kind ===
    "signedAnalog"
  ) {

    return (

      signed16(
        raw
      )

      /

      1000

    );

  }


  return (

    raw /
    1000

  );

}


/*
==================================================
POLL BMS
==================================================
*/

async function pollBms() {

  if (
    polling
  ) {

    return;

  }


  polling =
    true;


  try {

    const results =
      [];


    for (
      const point
      of POINTS
    ) {

      if (
        point.id === "in1" || point.id === "in2" || point.id === "in4"
      ) {

        // Bravo temperatures are signed 32-bit millidegrees, not a low word.
        const words = await readPlanksRegisterBlock(point.register - 1, 2);
        const raw32 = words.readInt32BE(0);
        const concrete = { raw: raw32, rawWords: [words.readUInt16BE(2), words.readUInt16BE(0)], value: raw32 / 1000 };


        results.push({

          ...point,

          raw:
            concrete.raw,

          rawWords:
            concrete.rawWords,

          value:
            concrete.value

        });


        continue;

      }


      const raw =

        await readRegister(

          point.register

        );


      results.push({

        ...point,

        raw,

        value:

          scaleValue(

            point,

            raw

          )

      });

    }


    latest = {

      ok:
        true,

      status:
        "online",

      error:
        null,

      host:
        BMS_HOST,

      port:
        BMS_PORT,

      unitId:
        UNIT_ID,

      function:
        3,

      results,

      timestamp:

        new Date()
          .toISOString()

    };

  }


  catch (
    error
  ) {

    latest = {

      ...latest,

      ok:
        false,

      status:
        "offline",

      error:
        error.message,

      timestamp:

        new Date()
          .toISOString()

    };

  }


  finally {

    polling =
      false;


    broadcast(
      latest
    );

  }

}


/*
==================================================
LATEST POINT VALUE
==================================================
*/

function getLatestValue(
  id
) {

  if (
    !latest.ok
  ) {

    return null;

  }


  const result =

    latest.results.find(

      point =>
        point.id === id

    );


  if (
    !result
  ) {

    return null;

  }


  const value =
    Number(
      result.value
    );


  return Number.isFinite(
    value
  )

  ?

  value

  :

  null;

}


/*
==================================================
LIVE 15 SECOND SAMPLE
==================================================
*/

function saveLiveSample() {

  if (
    !latest.ok
  ) {

    return;

  }


  const values = {

    in1:
      getLatestValue("in1"),

    in2:
      getLatestValue("in2"),

    in3:
      getLatestValue("in3"),

    in4:
      getLatestValue("in4"),

    in5:
      getLatestValue("in5"),

    diff:
      getLatestValue("diff")

  };


  if (

    Object.values(
      values
    ).some(

      value =>
        value === null

    )

  ) {

    return;

  }


  liveHistory.push({

    timestamp:

      new Date()
        .toISOString(),

    ...values

  });


  if (
    liveHistory.length >
    MAX_LIVE_SAMPLES
  ) {

    liveHistory =

      liveHistory.slice(

        -MAX_LIVE_SAMPLES

      );

  }

}
/*
==================================================
NEXT MINUTE
==================================================
*/

function getNextMinuteBoundary() {

  const next =
    new Date();


  next.setSeconds(
    0,
    0
  );


  next.setMinutes(

    next.getMinutes() +
    1

  );


  return next;

}


/*
==================================================
ARCHIVE ONE-MINUTE HISTORY
==================================================
*/

async function archiveTrendSample(
  recordedAt
) {

  if (
    !db
  ) {

    lastArchiveError =
      "DATABASE_URL not configured";


    return false;

  }


  if (
    !latest.ok
  ) {

    lastArchiveError =
      "BMS offline at archive time";


    return false;

  }


  const values = {

    in1:
      getLatestValue("in1"),

    in2:
      getLatestValue("in2"),

    in3:
      getLatestValue("in3"),

    in4:
      getLatestValue("in4"),

    in5:
      getLatestValue("in5"),

    diff:
      getLatestValue("diff")

  };


  if (

    Object.values(
      values
    ).some(

      value =>
        value === null

    )

  ) {

    lastArchiveError =
      "BMS values unavailable";


    return false;

  }


  try {

    const existing =

      await db.query(

        `

        SELECT id

        FROM trend_history

        WHERE recorded_at = $1

        LIMIT 1

        `,

        [
          recordedAt
        ]

      );


    if (
      existing.rowCount ===
      0
    ) {

      await db.query(

        `

        INSERT INTO trend_history (

          recorded_at,

          planks_in,

          planks_out,

          ambient,

          planks_concrete,

          planks_tank,

          ambient_concrete_diff

        )

        VALUES (

          $1,
          $2,
          $3,
          $4,
          $5,
          $6,
          $7

        )

        `,

        [

          recordedAt,

          values.in1,

          values.in2,

          values.in3,

          values.in4,

          values.in5,

          values.diff

        ]

      );

    }


    databaseConnected =
      true;


    lastArchiveAt =
      recordedAt;


    lastArchiveError =
      null;


    console.log(

      "1-minute trend history saved:",

      recordedAt.toISOString()

    );


    return true;

  }


  catch (
    error
  ) {

    databaseConnected =
      false;


    lastArchiveError =
      error.message;


    console.error(

      "History save failed:",

      error.message

    );


    return false;

  }

}


/*
==================================================
ARCHIVE T-BEAMS ONE-MINUTE HISTORY
Replicates the working Planks permanent logger.
==================================================
*/

async function archiveTBeamsTrendSample(
  recordedAt
) {

  if (
    !db
  ) {

    lastTBeamsArchiveError =
      "DATABASE_URL not configured";

    return false;

  }


  if (
    !tBeamsLatest.ok
  ) {

    lastTBeamsArchiveError =
      "T-Beams BMS offline at archive time";

    return false;

  }


  const values = {

    in1:
      getTBeamsLatestValue("in1"),

    in2:
      getTBeamsLatestValue("in2"),

    ambient:
      getTBeamsLatestValue("ambient"),

    in4:
      getTBeamsLatestValue("in4"),

    in5:
      getTBeamsLatestValue("in5"),

    diff:
      null

  };


  if (
    values.ambient !== null &&
    values.in4 !== null
  ) {
    values.diff =
      Number(
        (
          values.in4 -
          values.ambient
        ).toFixed(3)
      );
  }


  if (

    Object.values(
      values
    ).some(

      value =>
        value === null

    )

  ) {

    lastTBeamsArchiveError =
      "T-Beams values unavailable";

    return false;

  }


  try {

    const existing =

      await db.query(

        `

        SELECT id

        FROM tbeams_trend_history

        WHERE recorded_at = $1

        LIMIT 1

        `,

        [
          recordedAt
        ]

      );


    if (
      existing.rowCount ===
      0
    ) {

      await db.query(

        `

        INSERT INTO tbeams_trend_history (

          recorded_at,

          tbeams_in,

          tbeams_out,

          ambient,

          tbeams_concrete,

          tbeams_tank,

          ambient_concrete_diff

        )

        VALUES (

          $1,
          $2,
          $3,
          $4,
          $5,
          $6,
          $7

        )

        `,

        [

          recordedAt,

          values.in1,

          values.in2,

          values.ambient,

          values.in4,

          values.in5,

          values.diff

        ]

      );

    }


    databaseConnected =
      true;


    lastTBeamsArchiveAt =
      recordedAt;


    lastTBeamsArchiveError =
      null;


    console.log(

      "T-Beams 1-minute trend history saved:",

      recordedAt.toISOString()

    );


    return true;

  }


  catch (
    error
  ) {

    databaseConnected =
      false;


    lastTBeamsArchiveError =
      error.message;


    console.error(

      "T-Beams history save failed:",

      error.message

    );


    return false;

  }

}


/*
==================================================
SCHEDULE 1-MINUTE LOGGER
==================================================
*/

function scheduleNextArchive() {

  if (
    archiveTimer
  ) {

    clearTimeout(
      archiveTimer
    );

  }


  const next =
    getNextMinuteBoundary();


  nextArchiveAt =
    next;


  archiveTimer =

    setTimeout(

      async () => {

        await archiveTrendSample(
          next
        );


        await archiveTBeamsTrendSample(
          next
        );


        scheduleNextArchive();

      },

      Math.max(

        1000,

        next.getTime() -
        Date.now()

      )

    );

}


/*
==================================================
QUERY HISTORY
==================================================
*/

async function queryHistory(
  from,
  to
) {

  if (
    !db
  ) {

    throw new Error(
      "Database not configured"
    );

  }


  const result =

    await db.query(

      `

      SELECT

        recorded_at,

        planks_in,

        planks_out,

        ambient,

        planks_concrete,

        planks_tank,

        ambient_concrete_diff

      FROM trend_history

      WHERE

        recorded_at >= $1

      AND

        recorded_at <= $2

      ORDER BY

        recorded_at ASC

      `,

      [
        from,
        to
      ]

    );


  return result.rows;

}


/*
==================================================
QUERY T-BEAMS PERMANENT HISTORY
Returns the same sample field names used by the
existing T-Beams trend page.
==================================================
*/

// The 12 Nov 2026 16:41 Adelaide discontinuity affects multiple sensors at once.
// Break the historical graph line for the affected channels at the transition.
// Keep all original temperatures in PostgreSQL and preserve later/live readings.
const isNov12Transition = t => {
 const x = new Date(t).toISOString();
 return x === "2026-11-12T06:10:00.000Z" ||
        x === "2026-11-12T06:11:00.000Z";
};

async function queryTBeamsHistory(
  from,
  to
) {

  if (
    !db
  ) {

    throw new Error(
      "Database not configured"
    );

  }


  const result =

    await db.query(

      `

      SELECT

        recorded_at,

        tbeams_in,

        tbeams_out,

        ambient,

        tbeams_concrete,

        tbeams_tank,

        ambient_concrete_diff

      FROM tbeams_trend_history

      WHERE

        recorded_at >= $1

      AND

        recorded_at <= $2

      ORDER BY

        recorded_at ASC

      `,

      [
        from,
        to
      ]

    );


  // Display-only repair for three verified T-Beams Ambient dropouts
  // on 31 October 2026 (Adelaide time). Original PostgreSQL data is preserved.
  const ambientCorrections = new Map([
    ["2026-10-31T04:03:00.000Z", 23.4],
    ["2026-10-31T04:12:00.000Z", 23.7],
    ["2026-10-31T04:13:00.000Z", 23.75]
  ]);

  // Display-only correction of short, implausible Ambient dips.
  // Require nearby, stable measurements on both sides; preserve raw history.
  const shortAmbientDips = new Map();
  const samples = result.rows;
  const readAmbient = row => row.ambient == null ? NaN : Number(row.ambient);
  for (let i = 1; i < samples.length - 1;) {
    if (!(readAmbient(samples[i]) <= 5)) { i++; continue; }
    const start = i;
    while (i < samples.length - 1 && readAmbient(samples[i]) <= 5) i++;
    const left = samples[start - 1], right = samples[i];
    const a = readAmbient(left), b = readAmbient(right);
    const t0 = new Date(left.recorded_at).getTime();
    const t1 = new Date(right.recorded_at).getTime();
    if (i - start > 10 || !(a > 10 && a <= 60 && b > 10 && b <= 60) ||
        Math.abs(a - b) > 5 || !(t1 > t0 && t1 - t0 <= 660000)) continue;
    for (let j = start; j < i; j++) {
      const t = new Date(samples[j].recorded_at).getTime();
      if (t > t0 && t < t1) shortAmbientDips.set(j, Number((a + (b-a)*(t-t0)/(t1-t0)).toFixed(3)));
    }
  }

  return result.rows.map(
    (row, index, rows) => {
      const ambient =
        Number(row.ambient);

      const concrete =
        Number(row.tbeams_concrete);

      const previousAmbient =
        index > 0
        ? Number(rows[index - 1].ambient)
        : null;

      const nextAmbient =
        index < rows.length - 1
        ? Number(rows[index + 1].ambient)
        : null;

      const previousTime =
        index > 0
        ? new Date(rows[index - 1].recorded_at).getTime()
        : null;

      const currentTime =
        new Date(row.recorded_at).getTime();

      const nextTime =
        index < rows.length - 1
        ? new Date(rows[index + 1].recorded_at).getTime()
        : null;

      // Historical T-Beams Ambient suffered isolated false zero samples
      // before the 32-bit register fix. Repair only a single zero bracketed
      // by two plausible, closely matching readings. This changes display
      // history only; PostgreSQL remains untouched until the result is verified.
      const isolatedZero =
        ambient === 0 &&
        Number.isFinite(previousAmbient) &&
        Number.isFinite(nextAmbient) &&
        previousAmbient > 5 &&
        nextAmbient > 5 &&
        Math.abs(previousAmbient - nextAmbient) <= 5 &&
        Number.isFinite(previousTime) &&
        Number.isFinite(nextTime) &&
        currentTime - previousTime <= 180000 &&
        nextTime - currentTime <= 180000;

      const timestampKey = new Date(row.recorded_at).toISOString();
      const verifiedCorrection = ambient === 0
        ? ambientCorrections.get(timestampKey)
        : undefined;
      const displayAmbient =
        verifiedCorrection !== undefined
        ? verifiedCorrection
        : shortAmbientDips.has(index)
          ? shortAmbientDips.get(index)
          : isolatedZero
            ? Number(((previousAmbient + nextAmbient) / 2).toFixed(3))
            : ambient;

      const ambientValid =
        Number.isFinite(displayAmbient) &&
        displayAmbient >= -30 &&
        displayAmbient <= 60;

      const transitionGap = isNov12Transition(row.recorded_at);
      return {
        timestamp:
          new Date(row.recorded_at).toISOString(),
        in1:
          Number(row.tbeams_in),
        in2:
          Number(row.tbeams_out),
        ambient:
          transitionGap ? null :
          ambientValid
          ? displayAmbient
          : null,
        in4:
          concrete,
        in5:
          Number(row.tbeams_tank),
        diff:
          !transitionGap && ambientValid &&
          Number.isFinite(concrete)
          ? Number((concrete - displayAmbient).toFixed(3))
          : null
      };
    }
  );

}


/*
==================================================
REPAIR T-BEAMS HISTORY
Repairs isolated corrupt samples during the requested period by
interpolating each bad field between the nearest valid neighbours.
==================================================
*/

async function repairTBeamsHistory(
  from,
  to
) {

  if (!db) {
    throw new Error("Database not configured");
  }

  const result = await db.query(
    `
    SELECT
      id,
      recorded_at,
      tbeams_in,
      tbeams_out,
      ambient,
      tbeams_concrete,
      tbeams_tank,
      ambient_concrete_diff
    FROM tbeams_trend_history
    WHERE recorded_at >= $1 AND recorded_at <= $2
    ORDER BY recorded_at ASC
    `,
    [from, to]
  );

  const rows = result.rows;
  const fields = [
    "tbeams_in",
    "tbeams_out",
    "ambient",
    "tbeams_concrete",
    "tbeams_tank"
  ];

  const valid = value => {
    const n = Number(value);
    return Number.isFinite(n) && n >= -50 && n <= 150;
  };

  const updatesById = new Map();

  const setUpdate = (row, field, value) => {
    if (!updatesById.has(row.id)) {
      updatesById.set(row.id, {});
    }
    updatesById.get(row.id)[field] = Number(Number(value).toFixed(3));
  };

  // Pass 1: impossible values and isolated spikes.
  for (let i = 1; i < rows.length - 1; i++) {
    const row = rows[i];
    const previous = rows[i - 1];
    const next = rows[i + 1];

    for (const field of fields) {
      const currentValue = Number(row[field]);
      const previousValue = Number(previous[field]);
      const nextValue = Number(next[field]);

      const neighboursPlausible =
        valid(previousValue) &&
        valid(nextValue) &&
        Math.abs(previousValue - nextValue) <= 3;

      const impossible = !valid(currentValue);
      const isolatedZero =
        currentValue === 0 &&
        previousValue > 5 &&
        nextValue > 5;
      const isolatedSpike =
        valid(currentValue) &&
        Math.abs(currentValue - previousValue) >= 5 &&
        Math.abs(currentValue - nextValue) >= 5;

      if (
        neighboursPlausible &&
        (impossible || isolatedZero || isolatedSpike)
      ) {
        setUpdate(
          row,
          field,
          (previousValue + nextValue) / 2
        );
      }
    }
  }

  // Pass 2: repair short runs of zero/dropout samples.
  // Up to 10 consecutive one-minute samples are interpolated only when
  // both ends are plausible and close, so real operating changes survive.
  for (const field of fields) {
    let i = 1;

    while (i < rows.length - 1) {
      const value = Number(rows[i][field]);
      const dropout =
        !valid(value) ||
        value === 0;

      if (!dropout) {
        i++;
        continue;
      }

      const runStart = i;

      while (
        i < rows.length - 1 &&
        (
          !valid(Number(rows[i][field])) ||
          Number(rows[i][field]) === 0
        )
      ) {
        i++;
      }

      const runEnd = i - 1;
      const runLength = runEnd - runStart + 1;
      const beforeIndex = runStart - 1;
      const afterIndex = i;

      if (
        runLength <= 10 &&
        beforeIndex >= 0 &&
        afterIndex < rows.length
      ) {
        const beforeValue = Number(rows[beforeIndex][field]);
        const afterValue = Number(rows[afterIndex][field]);

        if (
          valid(beforeValue) &&
          valid(afterValue) &&
          beforeValue > 5 &&
          afterValue > 5 &&
          Math.abs(beforeValue - afterValue) <= 5
        ) {
          for (let j = runStart; j <= runEnd; j++) {
            const fraction =
              (j - beforeIndex) /
              (afterIndex - beforeIndex);
            const repairedValue =
              beforeValue +
              (afterValue - beforeValue) * fraction;
            setUpdate(rows[j], field, repairedValue);
          }
        }
      }
    }
  }

  // Pass 3: targeted Ambient near-zero cleanup. This is deliberately
  // separate from the generic spike rules because Ambient should not fall
  // from normal outdoor temperature to ~0 C for a few minutes and return.
  // Repair runs up to 60 minutes when valid normal readings bracket the run.
  let ambientCursor = 1;

  while (ambientCursor < rows.length - 1) {
    const ambientValue = Number(rows[ambientCursor].ambient);
    const nearZero =
      !Number.isFinite(ambientValue) ||
      ambientValue <= 5;

    if (!nearZero) {
      ambientCursor++;
      continue;
    }

    const runStart = ambientCursor;

    while (
      ambientCursor < rows.length - 1 &&
      (
        !Number.isFinite(Number(rows[ambientCursor].ambient)) ||
        Number(rows[ambientCursor].ambient) <= 5
      )
    ) {
      ambientCursor++;
    }

    const runEnd = ambientCursor - 1;
    const beforeIndex = runStart - 1;
    const afterIndex = ambientCursor;
    const runLength = runEnd - runStart + 1;

    if (
      runLength <= 60 &&
      beforeIndex >= 0 &&
      afterIndex < rows.length
    ) {
      const beforeAmbient = Number(rows[beforeIndex].ambient);
      const afterAmbient = Number(rows[afterIndex].ambient);

      if (
        valid(beforeAmbient) &&
        valid(afterAmbient) &&
        beforeAmbient > 10 &&
        afterAmbient > 10 &&
        Math.abs(beforeAmbient - afterAmbient) <= 8
      ) {
        for (let j = runStart; j <= runEnd; j++) {
          const fraction =
            (j - beforeIndex) /
            (afterIndex - beforeIndex);

          setUpdate(
            rows[j],
            "ambient",
            beforeAmbient +
            (afterAmbient - beforeAmbient) * fraction
          );
        }
      }
    }
  }

  let repaired = 0;

  for (const row of rows) {
    const updates = updatesById.get(row.id);
    if (!updates) {
      continue;
    }

    const repairedConcrete =
      updates.tbeams_concrete ?? Number(row.tbeams_concrete);
    const repairedAmbient =
      updates.ambient ?? Number(row.ambient);

    const repairedDiff =
      valid(repairedConcrete) && valid(repairedAmbient)
      ? Number((repairedConcrete - repairedAmbient).toFixed(3))
      : Number(row.ambient_concrete_diff);

    await db.query(
      `
      UPDATE tbeams_trend_history
      SET
        tbeams_in = $2,
        tbeams_out = $3,
        ambient = $4,
        tbeams_concrete = $5,
        tbeams_tank = $6,
        ambient_concrete_diff = $7
      WHERE id = $1
      `,
      [
        row.id,
        updates.tbeams_in ?? Number(row.tbeams_in),
        updates.tbeams_out ?? Number(row.tbeams_out),
        repairedAmbient,
        repairedConcrete,
        updates.tbeams_tank ?? Number(row.tbeams_tank),
        repairedDiff
      ]
    );

    repaired++;
  }

  return {
    scanned: rows.length,
    repaired
  };
}

async function queryTBeamsHistoryRange() {

  if (
    !db
  ) {

    throw new Error(
      "Database not configured"
    );

  }


  const result =

    await db.query(`

      SELECT

        COUNT(*)::INTEGER AS count,

        MIN(recorded_at) AS first,

        MAX(recorded_at) AS last

      FROM tbeams_trend_history

    `);


  const row =
    result.rows[0] || {};


  return {
    count:
      Number(row.count || 0),
    first:
      row.first
      ? new Date(row.first).toISOString()
      : null,
    last:
      row.last
      ? new Date(row.last).toISOString()
      : null
  };

}


/*
==================================================
FORMAT ADELAIDE DATE
==================================================
*/

function formatAdelaideDateTime(
  date
) {

  return new Intl.DateTimeFormat(

    "en-AU",

    {

      timeZone:
        "Australia/Adelaide",

      year:
        "numeric",

      month:
        "2-digit",

      day:
        "2-digit",

      hour:
        "2-digit",

      minute:
        "2-digit",

      second:
        "2-digit",

      hour12:
        false

    }

  ).format(
    date
  );

}


/*
==================================================
CSV ESCAPE
==================================================
*/

function csvValue(
  value
) {

  return (

    '"'

    +

    String(
      value ?? ""
    )
      .replace(
        /"/g,
        '""'
      )

    +

    '"'

  );

}


/*
==================================================
BUILD 8-HOUR CSV
==================================================
*/

function buildEmailCsv(
  rows
) {

  const lines = [

    [

      "Date / Time",

      "Planks In Deg.C",

      "Planks Out Deg.C",

      "Ambient Deg.C",

      "Planks Concrete Deg.C",

      "Planks Tank Deg.C",

      "Ambient - Concrete Differential Deg.C"

    ]
      .map(
        csvValue
      )
      .join(",")

  ];


  for (
    const row
    of rows
  ) {

    lines.push(

      [

        formatAdelaideDateTime(

          new Date(
            row.recorded_at
          )

        ),

        row.planks_in,

        row.planks_out,

        row.ambient,

        row.planks_concrete,

        row.planks_tank,

        row.ambient_concrete_diff

      ]
        .map(
          csvValue
        )
        .join(",")

    );

  }


  return lines.join(
    "\r\n"
  );

}
/*
==================================================
8-HOUR REPORT SLOT
==================================================
*/

function getCompletedEightHourPeriod() {

  const now =
    Date.now();


  const periodEndMs =

    Math.floor(

      now /
      EMAIL_REPORT_MS

    )

    *

    EMAIL_REPORT_MS;


  const periodStartMs =

    periodEndMs -
    EMAIL_REPORT_MS;


  return {

    from:
      new Date(
        periodStartMs
      ),

    to:
      new Date(
        periodEndMs
      )

  };

}


/*
==================================================
REPORT KEY
==================================================
*/

function makeReportKey(
  from,
  to
) {

  return (

    from.toISOString()

    +

    "__"

    +

    to.toISOString()

  );

}


/*
==================================================
CHECK IF REPORT ALREADY SENT
==================================================
*/

async function reportAlreadySent(
  reportKey
) {

  const result =

    await db.query(

      `

      SELECT id

      FROM trend_email_reports

      WHERE report_key = $1

      LIMIT 1

      `,

      [
        reportKey
      ]

    );


  return (
    result.rowCount >
    0
  );

}


/*
==================================================
SAVE EMAIL REPORT LOG
==================================================
*/

async function saveEmailReportLog(
  reportKey,
  from,
  to,
  count
) {

  await db.query(

    `

    INSERT INTO trend_email_reports (

      report_key,

      period_from,

      period_to,

      sent_at,

      recipient,

      row_count

    )

    VALUES (

      $1,
      $2,
      $3,
      NOW(),
      $4,
      $5

    )

    ON CONFLICT (report_key)
    DO NOTHING

    `,

    [

      reportKey,

      from,

      to,

      EMAIL_TO,

      count

    ]

  );

}


/*
==================================================
SEND 8-HOUR REPORT
==================================================
*/

async function sendEightHourReport() {

  if (
    !emailTransporter
  ) {

    lastEmailError =
      "Email is not configured";


    return false;

  }


  if (
    !db
  ) {

    lastEmailError =
      "Database is not configured";


    return false;

  }


  const period =

    getCompletedEightHourPeriod();


  const reportKey =

    makeReportKey(

      period.from,

      period.to

    );


  try {

    if (

      await reportAlreadySent(
        reportKey
      )

    ) {

      console.log(

        "8-hour email already sent:",

        reportKey

      );


      return true;

    }


    const rows =

      await queryHistory(

        period.from,

        period.to

      );


    const csv =

      buildEmailCsv(
        rows
      );


    const fromText =

      formatAdelaideDateTime(
        period.from
      );


    const toText =

      formatAdelaideDateTime(
        period.to
      );


    const fileDate =

      period.to
        .toISOString()
        .replace(
          /[:.]/g,
          "-"
        );


    const subject =

      `Greenair TrendLog - 8 Hour History - ${fromText} to ${toText}`;


    const text =

      `BIANCO PRECAST - GREENAIR TRENDLOG

Automatic 8-hour TrendLog report.

Period:
${fromText}
to
${toText}

History records:
${rows.length}

Logging interval:
1 minute

The stored TrendLog data is attached as a CSV file.

Greenair Controls
`;


    await emailTransporter.sendMail({

      from:
        EMAIL_USER,

      to:
        EMAIL_TO,

      subject,

      text,

      attachments: [

        {

          filename:

            `Greenair_TrendLog_8Hour_${fileDate}.csv`,

          content:
            csv,

          contentType:
            "text/csv"

        }

      ]

    });


    await saveEmailReportLog(

      reportKey,

      period.from,

      period.to,

      rows.length

    );


    emailConnected =
      true;


    lastEmailAt =
      new Date();


    lastEmailError =
      null;


    console.log(

      "8-hour TrendLog email sent to:",

      EMAIL_TO

    );


    console.log(

      "Rows emailed:",

      rows.length

    );


    return true;

  }


  catch (
    error
  ) {

    emailConnected =
      false;


    lastEmailError =
      error.message;


    console.error(

      "8-hour email failed:",

      error.message

    );


    return false;

  }

}


/*
==================================================
NEXT 8-HOUR BOUNDARY
==================================================
*/

function getNextEightHourBoundary() {

  const now =
    Date.now();


  const next =

    (

      Math.floor(

        now /
        EMAIL_REPORT_MS

      )

      +

      1

    )

    *

    EMAIL_REPORT_MS;


  return new Date(
    next
  );

}


/*
==================================================
SCHEDULE EMAIL
==================================================
*/

function scheduleNextEmail() {

  if (
    emailTimer
  ) {

    clearTimeout(
      emailTimer
    );

  }


  const next =

    getNextEightHourBoundary();


  nextEmailAt =
    next;


  const delay =

    Math.max(

      1000,

      next.getTime() -
      Date.now()

    );


  console.log(

    "Next 8-hour email:",

    next.toISOString()

  );


  emailTimer =

    setTimeout(

      async () => {

        await sendEightHourReport();


        scheduleNextEmail();

      },

      delay

    );

}


/*
==================================================
HISTORY RANGE
==================================================
*/

async function getHistoryRange() {

  if (
    !db
  ) {

    return {

      first:
        null,

      last:
        null,

      count:
        0

    };

  }


  const result =

    await db.query(`

      SELECT

        MIN(recorded_at) AS first,

        MAX(recorded_at) AS last,

        COUNT(*)::bigint AS count

      FROM trend_history

    `);


  const row =
    result.rows[0];


  return {

    first:

      row.first

      ?

      new Date(
        row.first
      ).toISOString()

      :

      null,


    last:

      row.last

      ?

      new Date(
        row.last
      ).toISOString()

      :

      null,


    count:

      Number(
        row.count
      )

  };

}
/*
==================================================
LOGIN USER
==================================================
*/

async function loginUser(
  request,
  response
) {

  if (
    !db
  ) {

    return sendJson(

      response,

      {
        ok: false,
        error: "Database unavailable"
      },

      503

    );

  }


  try {

    const body =
      await readJsonBody(
        request
      );


    const username =
      normaliseUsername(
        body.username
      );


    const password =
      String(
        body.password || ""
      );


    if (
      !username ||
      !password
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Username and password are required"
        },

        400

      );

    }


    const result =

      await db.query(

        `

        SELECT

          id,
          username,
          password_hash,
          role,
          active

        FROM app_users

        WHERE
          lower(username) =
          lower($1)

        LIMIT 1

        `,

        [
          username
        ]

      );


    if (
      result.rowCount === 0
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Incorrect username or password"
        },

        401

      );

    }


    const user =
      result.rows[0];


    if (
      !user.active
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "This account has been disabled"
        },

        403

      );

    }


    if (

      !verifyPassword(

        password,

        user.password_hash

      )

    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Incorrect username or password"
        },

        401

      );

    }


    /*
    REMOVE ANY EXPIRED SESSIONS
    */

    await db.query(`

      DELETE FROM app_sessions

      WHERE expires_at <= NOW()

    `);


    /*
    CREATE NEW SESSION
    */

    await createSession(

      response,

      user.id

    );


    /*
    RECORD LOGIN TIME
    */

    await db.query(

      `

      UPDATE app_users

      SET
        last_login_at = NOW()

      WHERE id = $1

      `,

      [
        user.id
      ]

    );


    return sendJson(

      response,

      {

        ok:
          true,

        user: {

          id:
            user.id,

          username:
            user.username,

          role:
            user.role

        }

      }

    );

  }


  catch (
    error
  ) {

    console.error(

      "Login failed:",

      error.message

    );


    return sendJson(

      response,

      {
        ok: false,
        error: "Unable to log in"
      },

      500

    );

  }

}


/*
==================================================
LOGOUT USER
==================================================
*/

async function logoutUser(
  request,
  response
) {

  try {

    await deleteSession(
      request
    );

  }

  catch (
    error
  ) {

    console.error(

      "Logout session cleanup failed:",

      error.message

    );

  }


  clearSessionCookie(
    response
  );


  return sendJson(

    response,

    {
      ok: true
    }

  );

}


/*
==================================================
CURRENT USER
==================================================
*/

async function currentUserApi(
  request,
  response
) {

  try {

    const user =

      await getAuthenticatedUser(
        request
      );


    if (
      !user
    ) {

      return sendJson(

        response,

        {
          ok: false,
          authenticated: false
        },

        401

      );

    }


    return sendJson(

      response,

      {

        ok:
          true,

        authenticated:
          true,

        user: {

          id:
            user.id,

          username:
            user.username,

          role:
            user.role

        }

      }

    );

  }


  catch (
    error
  ) {

    return sendJson(

      response,

      {
        ok: false,
        error: error.message
      },

      500

    );

  }

}


/*
==================================================
REQUIRE LOGIN
==================================================
*/

async function requireAuthenticatedUser(
  request,
  response
) {

  try {

    const user =

      await getAuthenticatedUser(
        request
      );


    if (
      !user
    ) {

      sendJson(

        response,

        {
          ok:
            false,

          error:
            "Authentication required"

        },

        401

      );


      return null;

    }


    return user;

  }


  catch (
    error
  ) {

    sendJson(

      response,

      {
        ok: false,
        error: "Authentication check failed"
      },

      500

    );


    return null;

  }

}


/*
==================================================
REQUIRE MASTER
==================================================
*/

async function requireMasterUser(
  request,
  response
) {

  const user =

    await requireAuthenticatedUser(

      request,

      response

    );


  if (
    !user
  ) {

    return null;

  }


  if (
    user.role !==
    "master"
  ) {

    sendJson(

      response,

      {
        ok: false,
        error: "Master access required"
      },

      403

    );


    return null;

  }


  return user;

}


/*
==================================================
MANUAL OVERRIDE AUDIT
==================================================
*/

async function recordManualOverrideAudit({
  authUser,
  systemKey,
  systemName,
  host,
  port,
  unitId,
  controlKey,
  controlName,
  register,
  oldValue,
  requestedValue,
  readBackValue,
  success,
  error
}) {

  if (
    !db
    ||
    !authUser
  ) {

    return;

  }


  try {

    await db.query(
      `
      INSERT INTO manual_override_audit (
        user_id,
        username,
        user_role,
        system_key,
        system_name,
        host,
        port,
        unit_id,
        control_key,
        control_name,
        register,
        old_value,
        requested_value,
        readback_value,
        success,
        error
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16
      )
      `,
      [
        authUser.id || null,
        String(authUser.username || "Unknown"),
        String(authUser.role || "user"),
        systemKey,
        systemName,
        host,
        port,
        unitId,
        controlKey,
        controlName,
        register,
        Number.isInteger(oldValue) ? oldValue : null,
        requestedValue,
        Number.isInteger(readBackValue) ? readBackValue : null,
        Boolean(success),
        error ? String(error).slice(0, 2000) : null
      ]
    );

  }

  catch (
    auditError
  ) {

    console.error(
      "Manual override audit insert failed:",
      auditError.message
    );

  }

}


async function manualOverrideLogApi(
  request,
  response,
  url
) {

  const master =
    await requireMasterUser(
      request,
      response
    );


  if (
    !master
  ) {

    return;

  }


  try {

    const requestedLimit =
      Number.parseInt(
        url.searchParams.get("limit") || "100",
        10
      );


    const limit =
      Number.isFinite(requestedLimit)
      ? Math.min(500, Math.max(1, requestedLimit))
      : 100;


    const system =
      String(
        url.searchParams.get("system") || ""
      ).trim().toLowerCase();


    const username =
      String(
        url.searchParams.get("username") || ""
      ).trim();


    const successText =
      String(
        url.searchParams.get("success") || ""
      ).trim().toLowerCase();


    const where = [];
    const values = [];


    if (
      system === "planks"
      ||
      system === "tbeams"
    ) {

      values.push(system);
      where.push(
        `system_key = $${values.length}`
      );

    }


    if (
      username
    ) {

      values.push(`%${username}%`);
      where.push(
        `username ILIKE $${values.length}`
      );

    }


    if (
      successText === "true"
      ||
      successText === "false"
    ) {

      values.push(
        successText === "true"
      );

      where.push(
        `success = $${values.length}`
      );

    }


    values.push(limit);


    const whereSql =
      where.length
      ? `WHERE ${where.join(" AND ")}`
      : "";


    const result =
      await db.query(
        `
        SELECT
          id,
          username,
          user_role,
          system_key,
          system_name,
          host,
          port,
          unit_id,
          control_key,
          control_name,
          register,
          old_value,
          requested_value,
          readback_value,
          success,
          error,
          created_at
        FROM manual_override_audit
        ${whereSql}
        ORDER BY created_at DESC, id DESC
        LIMIT $${values.length}
        `,
        values
      );


    return sendJson(
      response,
      {
        ok: true,
        count: result.rowCount,
        entries: result.rows
      }
    );

  }

  catch (
    error
  ) {

    console.error(
      "Manual override log read failed:",
      error.message
    );


    return sendJson(
      response,
      {
        ok: false,
        error: error.message
      },
      500
    );

  }

}


/*
==================================================
LIST USERS
MASTER ONLY
==================================================
*/

async function listUsersApi(
  request,
  response
) {

  const master =

    await requireMasterUser(

      request,

      response

    );


  if (
    !master
  ) {

    return;

  }


  try {

    const result =

      await db.query(`

        SELECT

          id,
          username,
          role,
          active,
          created_at,
          last_login_at

        FROM app_users

        ORDER BY

          CASE
            WHEN role = 'master'
            THEN 0
            ELSE 1
          END,

          lower(username)

      `);


    return sendJson(

      response,

      {

        ok:
          true,

        users:

          result.rows.map(

            user => ({

              id:
                user.id,

              username:
                user.username,

              role:
                user.role,

              active:
                user.active,

              createdAt:

                user.created_at

                ?

                new Date(
                  user.created_at
                ).toISOString()

                :

                null,

              lastLoginAt:

                user.last_login_at

                ?

                new Date(
                  user.last_login_at
                ).toISOString()

                :

                null

            })

          )

      }

    );

  }


  catch (
    error
  ) {

    return sendJson(

      response,

      {
        ok: false,
        error: error.message
      },

      500

    );

  }

}


/*
==================================================
CREATE USER
MASTER ONLY
==================================================
*/

async function createUserApi(
  request,
  response
) {

  const master =

    await requireMasterUser(

      request,

      response

    );


  if (
    !master
  ) {

    return;

  }


  try {

    const body =
      await readJsonBody(
        request
      );


    const username =

      normaliseUsername(
        body.username
      );


    const password =

      String(
        body.password || ""
      );


    /*
    USERNAME RULES
    */

    if (
      username.length < 3
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Username must be at least 3 characters"
        },

        400

      );

    }


    if (

      !/^[A-Za-z0-9._-]+$/.test(
        username
      )

    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Username can only contain letters, numbers, dot, dash and underscore"
        },

        400

      );

    }


    /*
    PASSWORD RULES
    */

    if (
      password.length < 8
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Password must be at least 8 characters"
        },

        400

      );

    }


    /*
    CHECK DUPLICATE USERNAME
    */

    const existing =

      await db.query(

        `

        SELECT id

        FROM app_users

        WHERE
          lower(username) =
          lower($1)

        LIMIT 1

        `,

        [
          username
        ]

      );


    if (
      existing.rowCount > 0
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "That username already exists"
        },

        409

      );

    }


    /*
    NORMAL ACCOUNTS ARE ALWAYS
    CREATED AS ROLE = USER
    */

    const created =

      await db.query(

        `

        INSERT INTO app_users (

          username,
          password_hash,
          role,
          active

        )

        VALUES (

          $1,
          $2,
          'user',
          TRUE

        )

        RETURNING

          id,
          username,
          role,
          active,
          created_at

        `,

        [

          username,

          hashPassword(
            password
          )

        ]

      );


    console.log(

      "TrendLog user created:",

      username,

      "by",

      master.username

    );


    return sendJson(

      response,

      {

        ok:
          true,

        user:
          created.rows[0]

      },

      201

    );

  }


  catch (
    error
  ) {

    console.error(

      "Create user failed:",

      error.message

    );


    return sendJson(

      response,

      {
        ok: false,
        error: error.message
      },

      500

    );

  }

}


/*
==================================================
RESET USER PASSWORD
MASTER ONLY
==================================================
*/

async function resetUserPasswordApi(
  request,
  response
) {

  const master =

    await requireMasterUser(

      request,

      response

    );


  if (
    !master
  ) {

    return;

  }


  try {

    const body =

      await readJsonBody(
        request
      );


    const userId =

      Number(
        body.userId
      );


    const password =

      String(
        body.password || ""
      );


    if (
      !Number.isInteger(
        userId
      )
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Invalid user"
        },

        400

      );

    }


    if (
      password.length < 8
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Password must be at least 8 characters"
        },

        400

      );

    }


    const userResult =

      await db.query(

        `

        SELECT

          id,
          username,
          role

        FROM app_users

        WHERE id = $1

        LIMIT 1

        `,

        [
          userId
        ]

      );


    if (
      userResult.rowCount === 0
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "User not found"
        },

        404

      );

    }


    const target =
      userResult.rows[0];


    /*
    DON'T RESET A MASTER ACCOUNT
    FROM USER MANAGEMENT.

    THE MASTER PASSWORD IS MANAGED
    THROUGH THE MASTER LOGIN SETUP.
    */

    if (
      target.role ===
      "master"
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "Master password cannot be reset from User Management"
        },

        403

      );

    }


    await db.query(

      `

      UPDATE app_users

      SET
        password_hash = $1

      WHERE id = $2

      `,

      [

        hashPassword(
          password
        ),

        userId

      ]

    );


    /*
    LOG THEM OUT OF ALL DEVICES
    AFTER PASSWORD RESET
    */

    await db.query(

      `

      DELETE FROM app_sessions

      WHERE user_id = $1

      `,

      [
        userId
      ]

    );


    console.log(

      "Password reset for:",

      target.username,

      "by",

      master.username

    );


    return sendJson(

      response,

      {
        ok: true
      }

    );

  }


  catch (
    error
  ) {

    return sendJson(

      response,

      {
        ok: false,
        error: error.message
      },

      500

    );

  }

}


/*
==================================================
ENABLE / DISABLE USER
MASTER ONLY
==================================================
*/

async function setUserActiveApi(
  request,
  response
) {

  const master =

    await requireMasterUser(

      request,

      response

    );


  if (
    !master
  ) {

    return;

  }


  try {

    const body =

      await readJsonBody(
        request
      );


    const userId =

      Number(
        body.userId
      );


    const active =

      Boolean(
        body.active
      );


    const userResult =

      await db.query(

        `

        SELECT

          id,
          username,
          role

        FROM app_users

        WHERE id = $1

        LIMIT 1

        `,

        [
          userId
        ]

      );


    if (
      userResult.rowCount === 0
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "User not found"
        },

        404

      );

    }


    const target =
      userResult.rows[0];


    /*
    MASTER CANNOT BE DISABLED
    */

    if (
      target.role ===
      "master"
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "The Master account cannot be disabled"
        },

        403

      );

    }


    await db.query(

      `

      UPDATE app_users

      SET
        active = $1

      WHERE id = $2

      `,

      [
        active,
        userId
      ]

    );


    /*
    IF DISABLED,
    REMOVE ALL SESSIONS
    */

    if (
      !active
    ) {

      await db.query(

        `

        DELETE FROM app_sessions

        WHERE user_id = $1

        `,

        [
          userId
        ]

      );

    }


    console.log(

      active
        ? "User enabled:"
        : "User disabled:",

      target.username,

      "by",

      master.username

    );


    return sendJson(

      response,

      {
        ok: true,
        active
      }

    );

  }


  catch (
    error
  ) {

    return sendJson(

      response,

      {
        ok: false,
        error: error.message
      },

      500

    );

  }

}


/*
==================================================
DELETE USER
MASTER ONLY
==================================================
*/

async function deleteUserApi(
  request,
  response
) {

  const master =

    await requireMasterUser(

      request,

      response

    );


  if (
    !master
  ) {

    return;

  }


  try {

    const body =

      await readJsonBody(
        request
      );


    const userId =

      Number(
        body.userId
      );


    const userResult =

      await db.query(

        `

        SELECT

          id,
          username,
          role

        FROM app_users

        WHERE id = $1

        LIMIT 1

        `,

        [
          userId
        ]

      );


    if (
      userResult.rowCount === 0
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "User not found"
        },

        404

      );

    }


    const target =
      userResult.rows[0];


    /*
    MASTER ACCOUNT CANNOT BE DELETED
    */

    if (
      target.role ===
      "master"
    ) {

      return sendJson(

        response,

        {
          ok: false,
          error: "The Master account cannot be deleted"
        },

        403

      );

    }


    await db.query(

      `

      DELETE FROM app_users

      WHERE id = $1

      `,

      [
        userId
      ]

    );


    console.log(

      "TrendLog user deleted:",

      target.username,

      "by",

      master.username

    );


    return sendJson(

      response,

      {
        ok: true
      }

    );

  }


  catch (
    error
  ) {

    return sendJson(

      response,

      {
        ok: false,
        error: error.message
      },

      500

    );

  }

}
/*
==================================================
SERVER SENT EVENTS
==================================================
*/

function broadcast(
  state
) {

  const payload =

    `event: state\n`

    +

    `data: ${JSON.stringify(state)}\n\n`;


  for (
    const response
    of streamClients
  ) {

    try {

      response.write(
        payload
      );

    }

    catch {

      streamClients.delete(
        response
      );

    }

  }

}


/*
==================================================
SEND JSON
==================================================
*/

function sendJson(
  response,
  object,
  status = 200
) {

  const data =

    Buffer.from(

      JSON.stringify(
        object
      )

    );


  response.writeHead(

    status,

    {

      "Content-Type":
        "application/json; charset=utf-8",

      "Content-Length":
        data.length,

      "Cache-Control":
        "no-store",

      "X-Content-Type-Options":
        "nosniff",

      "X-Frame-Options":
        "DENY"

    }

  );


  response.end(
    data
  );

}


/*
==================================================
REDIRECT
==================================================
*/

function redirect(
  response,
  location
) {

  response.writeHead(

    302,

    {

      "Location":
        location,

      "Cache-Control":
        "no-store"

    }

  );


  response.end();

}


/*
==================================================
CONTENT TYPES
==================================================
*/

function getContentType(
  filePath
) {

  if (
    filePath.endsWith(
      ".html"
    )
  ) {

    return "text/html; charset=utf-8";

  }


  if (
    filePath.endsWith(
      ".css"
    )
  ) {

    return "text/css; charset=utf-8";

  }


  if (
    filePath.endsWith(
      ".js"
    )
  ) {

    return "application/javascript; charset=utf-8";

  }


  if (
    filePath.endsWith(
      ".json"
    )
  ) {

    return "application/json; charset=utf-8";

  }


  if (
    filePath.endsWith(
      ".png"
    )
  ) {

    return "image/png";

  }


  if (

    filePath.endsWith(
      ".jpg"
    )

    ||

    filePath.endsWith(
      ".jpeg"
    )

  ) {

    return "image/jpeg";

  }


  if (
    filePath.endsWith(
      ".svg"
    )
  ) {

    return "image/svg+xml";

  }


  return "application/octet-stream";

}


/*
==================================================
SERVE ONE PUBLIC FILE
==================================================
*/

function servePublicFile(
  response,
  relativePath
) {

  const publicRoot =

    path.resolve(

      __dirname,

      "public"

    );


  const filePath =

    path.resolve(

      publicRoot,

      relativePath

    );


  /*
  STOP PATH TRAVERSAL
  */

  if (

    !filePath.startsWith(
      publicRoot
    )

  ) {

    response.writeHead(
      403
    );


    response.end(
      "Forbidden"
    );


    return;

  }


  fs.readFile(

    filePath,

    (
      error,
      data
    ) => {


      if (
        error
      ) {

        response.writeHead(
          404
        );


        response.end(
          "Not found"
        );


        return;

      }


      response.writeHead(

        200,

        {

          "Content-Type":
            getContentType(
              filePath
            ),

          "Cache-Control":
            "no-store",

          "X-Content-Type-Options":
            "nosniff",

          "X-Frame-Options":
            "DENY"

        }

      );


      response.end(
        data
      );

    }

  );

}


/*
==================================================
SERVE PROTECTED STATIC FILE
==================================================
*/

function serveProtectedStatic(
  request,
  response
) {

  const url =

    new URL(

      request.url,

      `http://${request.headers.host || "localhost"}`

    );


  let requested =

    url.pathname === "/"

    ?

    "/index.html"

    :

    url.pathname;


  /*
  NEVER LET STATIC ACCESS
  SERVE LOGIN OR ADMIN VIA
  RANDOM PATH TRICKS
  */

  if (
    requested ===
    "/login.html"
  ) {

    return servePublicFile(

      response,

      "login.html"

    );

  }


  if (
    requested ===
    "/admin.html"
  ) {

    return servePublicFile(

      response,

      "admin.html"

    );

  }


  requested =

    requested.replace(

      /^\/+/,

      ""

    );


  servePublicFile(

    response,

    requested

  );

}


/*
==================================================
HTTP SERVER
==================================================
*/

const server =

  http.createServer(

    async (
      request,
      response
    ) => {


      const url =

        new URL(

          request.url,

          `http://${request.headers.host || "localhost"}`

        );


      /*
      BASIC SECURITY HEADERS
      */

      response.setHeader(

        "Referrer-Policy",

        "same-origin"

      );


      response.setHeader(

        "X-Content-Type-Options",

        "nosniff"

      );


      response.setHeader(

        "X-Frame-Options",

        "DENY"

      );


      /*
      ================================================
      PUBLIC LOGIN PAGE
      ================================================
      */

      if (

        url.pathname ===
        "/login"

        ||

        url.pathname ===
        "/login.html"

      ) {

        try {

          const existingUser =

            await getAuthenticatedUser(
              request
            );


          if (
            existingUser
          ) {

            return redirect(

              response,

              "/"

            );

          }

        }

        catch {}


        return servePublicFile(

          response,

          "login.html"

        );

      }


      /*
      ================================================
      LOGIN API
      PUBLIC
      ================================================
      */

      if (

        url.pathname ===
        "/api/auth/login"

        &&

        request.method ===
        "POST"

      ) {

        return loginUser(

          request,

          response

        );

      }


      /*
      ================================================
      PUBLIC T-BEAMS READ-ONLY API
      These routes are intentionally available before
      the login gate. They do NOT permit Modbus writes.
      ================================================
      */

      if (
        url.pathname ===
        "/api/tbeams/state"

        &&

        request.method ===
        "GET"
      ) {

        return sendJson(
          response,
          tBeamsLatest,
          tBeamsLatest.ok
          ?
          200
          :
          503
        );

      }


      if (
        url.pathname ===
        "/api/tbeams/trend"

        &&

        request.method ===
        "GET"
      ) {

        // Clean short Ambient zero/dropout runs in the live buffer before
        // sending them to the graph. This also catches the multi-sample
        // vertical plunge that the old single-point repair missed.
        const repairedSamples =
          tBeamsLiveHistory.map(sample => ({ ...sample }));

        let ambientIndex = 1;

        while (ambientIndex < repairedSamples.length - 1) {

          const ambientValue =
            Number(repairedSamples[ambientIndex].ambient);

          if (
            Number.isFinite(ambientValue) &&
            ambientValue !== 0
          ) {
            ambientIndex++;
            continue;
          }

          const runStart = ambientIndex;

          while (
            ambientIndex < repairedSamples.length - 1 &&
            (
              !Number.isFinite(
                Number(repairedSamples[ambientIndex].ambient)
              ) ||
              Number(repairedSamples[ambientIndex].ambient) === 0
            )
          ) {
            ambientIndex++;
          }

          const runEnd = ambientIndex - 1;
          const beforeIndex = runStart - 1;
          const afterIndex = ambientIndex;
          const runLength = runEnd - runStart + 1;

          if (
            runLength <= 40 &&
            beforeIndex >= 0 &&
            afterIndex < repairedSamples.length
          ) {
            const beforeAmbient =
              Number(repairedSamples[beforeIndex].ambient);
            const afterAmbient =
              Number(repairedSamples[afterIndex].ambient);

            if (
              Number.isFinite(beforeAmbient) &&
              Number.isFinite(afterAmbient) &&
              beforeAmbient > 5 &&
              afterAmbient > 5 &&
              Math.abs(beforeAmbient - afterAmbient) <= 5
            ) {
              for (let j = runStart; j <= runEnd; j++) {
                const fraction =
                  (j - beforeIndex) /
                  (afterIndex - beforeIndex);

                const repairedAmbient =
                  Number(
                    (
                      beforeAmbient +
                      (afterAmbient - beforeAmbient) * fraction
                    ).toFixed(3)
                  );

                repairedSamples[j].ambient =
                  repairedAmbient;

                const concrete =
                  Number(repairedSamples[j].in4);

                if (Number.isFinite(concrete)) {
                  repairedSamples[j].diff =
                    Number(
                      (concrete - repairedAmbient).toFixed(3)
                    );
                }
              }
            }
          }
        }


        return sendJson(
          response,
          {
            ok: true,
            sampleIntervalMs:
              LIVE_SAMPLE_MS,
            count:
              repairedSamples.length,
            samples:
              repairedSamples
          }
        );

      }


      if (
        url.pathname ===
        "/api/tbeams/history/repair-last-5-days"

        &&

        request.method ===
        "POST"
      ) {

        try {

          const to =
            new Date();

          const from =
            new Date(
              to.getTime() -
              5 * 24 * 60 * 60 * 1000
            );

          const repair =
            await repairTBeamsHistory(
              from,
              to
            );

          return sendJson(
            response,
            {
              ok: true,
              from: from.toISOString(),
              to: to.toISOString(),
              ...repair
            }
          );

        }

        catch (error) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            500
          );

        }

      }


      if (
        url.pathname ===
        "/api/tbeams/history/range"

        &&

        request.method ===
        "GET"
      ) {

        try {

          const range =
            await queryTBeamsHistoryRange();


          return sendJson(
            response,
            {
              ok: true,
              ...range
            }
          );

        }

        catch (
          error
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            500
          );

        }

      }

      if (
        url.pathname ===
        "/api/tbeams/history"

        &&

        request.method ===
        "GET"
      ) {

        const fromText =
          url.searchParams.get(
            "from"
          );


        const toText =
          url.searchParams.get(
            "to"
          );


        if (
          !fromText
          ||
          !toText
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error:
                "from and to are required"
            },
            400
          );

        }


        const from =
          new Date(
            fromText
          );


        const to =
          new Date(
            toText
          );


        if (
          Number.isNaN(
            from.getTime()
          )
          ||
          Number.isNaN(
            to.getTime()
          )
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error:
                "Invalid date range"
            },
            400
          );

        }


        if (
          from >
          to
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error:
                "From must be before To"
            },
            400
          );

        }


        try {

          const samples =
            await queryTBeamsHistory(
              from,
              to
            );

          const cleanSamples =
            samples.filter(
              sample =>
                ["in1", "in2", "ambient", "in4", "in5"].every(
                  key => {
                    const value = Number(sample[key]);
                    return Number.isFinite(value) && value >= -50 && value <= 150;
                  }
                ) &&
                Number.isFinite(Number(sample.diff)) &&
                Number(sample.diff) >= -150 &&
                Number(sample.diff) <= 150
            );


          return sendJson(
            response,
            {
              ok: true,
              count:
                cleanSamples.length,
              from:
                from.toISOString(),
              to:
                to.toISOString(),
              samples:
                cleanSamples
            }
          );

        }

        catch (
          error
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            500
          );

        }

      }

      if (
        url.pathname ===
        "/api/tbeams/stream"

        &&

        request.method ===
        "GET"
      ) {

        response.writeHead(
          200,
          {
            "Content-Type":
              "text/event-stream",

            "Cache-Control":
              "no-cache, no-transform",

            "Connection":
              "keep-alive",

            "X-Accel-Buffering":
              "no"
          }
        );


        response.write(
          `event: state\ndata: ${JSON.stringify(tBeamsLatest)}\n\n`
        );


        tBeamsStreamClients.add(
          response
        );


        const keepAlive =
          setInterval(
            () => {

              try {

                response.write(
                  ": keepalive\n\n"
                );

              }


              catch {}

            },
            15000
          );


        request.on(
          "close",
          () => {

            clearInterval(
              keepAlive
            );


            tBeamsStreamClients.delete(
              response
            );

          }
        );


        return;

      }


      /*
      ================================================
      EVERYTHING BELOW REQUIRES LOGIN
      ================================================
      */

      let authUser =
        null;


      try {

        authUser =

          await getAuthenticatedUser(
            request
          );

      }


      catch (
        error
      ) {

        console.error(

          "Authentication lookup failed:",

          error.message

        );


        if (
          url.pathname.startsWith(
            "/api/"
          )
        ) {

          return sendJson(

            response,

            {

              ok:
                false,

              error:
                "Authentication database error"

            },

            500

          );

        }


        return redirect(

          response,

          "/login"

        );

      }


      if (
        !authUser
      ) {

        if (
          url.pathname.startsWith(
            "/api/"
          )
        ) {

          return sendJson(

            response,

            {

              ok:
                false,

              error:
                "Login required"

            },

            401

          );

        }


      /*
      ================================================
      DROPBOX CONNECT
      MASTER ONLY
      ================================================
      */

      if (
        url.pathname ===
        "/dropbox/connect"
      ) {

        if (
          authUser.role !==
          "master"
        ) {

          response.writeHead(
            403,
            {
              "Content-Type":
                "text/plain; charset=utf-8"
            }
          );

          response.end(
            "Master access required."
          );

          return;

        }


        if (
          !DROPBOX_APP_KEY
          ||
          !DROPBOX_APP_SECRET
        ) {

          response.writeHead(
            500,
            {
              "Content-Type":
                "text/plain; charset=utf-8"
            }
          );

          response.end(
            "Dropbox is not configured in Render."
          );

          return;

        }


        const state =
          createDropboxOAuthState();


        const authorizeUrl =
          new URL(
            "https://www.dropbox.com/oauth2/authorize"
          );


        authorizeUrl.searchParams.set(
          "client_id",
          DROPBOX_APP_KEY
        );


        authorizeUrl.searchParams.set(
          "response_type",
          "code"
        );


        authorizeUrl.searchParams.set(
          "token_access_type",
          "offline"
        );


        authorizeUrl.searchParams.set(
          "redirect_uri",
          DROPBOX_REDIRECT_URI
        );


        authorizeUrl.searchParams.set(
          "state",
          state
        );


        return redirect(
          response,
          authorizeUrl.toString()
        );

      }


      /*
      ================================================
      DROPBOX CALLBACK
      MASTER ONLY
      ================================================
      */

      if (
        url.pathname ===
        "/dropbox/callback"
      ) {

        if (
          authUser.role !==
          "master"
        ) {

          response.writeHead(
            403,
            {
              "Content-Type":
                "text/plain; charset=utf-8"
            }
          );

          response.end(
            "Master access required."
          );

          return;

        }


        const errorText =
          url.searchParams.get(
            "error_description"
          )
          ||
          url.searchParams.get(
            "error"
          );


        if (
          errorText
        ) {

          response.writeHead(
            400,
            {
              "Content-Type":
                "text/plain; charset=utf-8"
            }
          );

          response.end(
            `Dropbox authorization failed: ${errorText}`
          );

          return;

        }


        const code =
          url.searchParams.get(
            "code"
          );


        const state =
          url.searchParams.get(
            "state"
          );


        if (
          !code
          ||
          !state
          ||
          !consumeDropboxOAuthState(
            state
          )
        ) {

          response.writeHead(
            400,
            {
              "Content-Type":
                "text/plain; charset=utf-8"
            }
          );

          response.end(
            "Invalid or expired Dropbox authorization request."
          );

          return;

        }


        try {

          const tokenBody =
            new URLSearchParams();


          tokenBody.set(
            "code",
            code
          );


          tokenBody.set(
            "grant_type",
            "authorization_code"
          );


          tokenBody.set(
            "client_id",
            DROPBOX_APP_KEY
          );


          tokenBody.set(
            "client_secret",
            DROPBOX_APP_SECRET
          );


          tokenBody.set(
            "redirect_uri",
            DROPBOX_REDIRECT_URI
          );


          const tokenResponse =
            await fetch(
              "https://api.dropboxapi.com/oauth2/token",
              {
                method:
                  "POST",

                headers:
                  {
                    "Content-Type":
                      "application/x-www-form-urlencoded"
                  },

                body:
                  tokenBody.toString()
              }
            );


          const tokenData =
            await tokenResponse.json();


          if (
            !tokenResponse.ok
          ) {

            throw new Error(
              tokenData.error_description
              ||
              tokenData.error
              ||
              "Dropbox token exchange failed"
            );

          }


          if (
            !tokenData.refresh_token
          ) {

            throw new Error(
              "Dropbox did not return a refresh token. Reconnect using offline access."
            );

          }


          const safeToken =
            String(
              tokenData.refresh_token
            )
              .replaceAll(
                "&",
                "&amp;"
              )
              .replaceAll(
                "<",
                "&lt;"
              )
              .replaceAll(
                ">",
                "&gt;"
              )
              .replaceAll(
                '"',
                "&quot;"
              );


          response.writeHead(
            200,
            {
              "Content-Type":
                "text/html; charset=utf-8",

              "Cache-Control":
                "no-store"
            }
          );


          response.end(
            `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Dropbox Connected</title>
<style>
body{font-family:Arial,Helvetica,sans-serif;background:#f3f5f4;padding:30px;color:#222}
.card{max-width:760px;margin:auto;background:#fff;border:1px solid #ddd;border-radius:10px;padding:24px;box-shadow:0 6px 24px rgba(0,0,0,.08)}
h1{color:#1b5e20;margin-top:0}
.token{word-break:break-all;background:#f5f5f5;border:1px solid #ccc;border-radius:6px;padding:14px;font-family:monospace;font-size:13px}
.warning{color:#b00020;font-weight:700}
</style>
</head>
<body>
<div class="card">
<h1>Dropbox connected successfully</h1>
<p>Your Dropbox refresh token has been created.</p>
<p class="warning">Keep this token private. Do not paste it into ChatGPT.</p>
<p>Copy the token below and add it to Render as <strong>DROPBOX_REFRESH_TOKEN</strong>.</p>
<div class="token">${safeToken}</div>
</div>
</body>
</html>`
          );


          return;

        }


        catch (
          error
        ) {

          response.writeHead(
            500,
            {
              "Content-Type":
                "text/plain; charset=utf-8",

              "Cache-Control":
                "no-store"
            }
          );


          response.end(
            `Dropbox connection failed: ${error.message}`
          );


          return;

        }

      }


        return redirect(

          response,

          "/login"

        );

      }


      /*
      ================================================
      CURRENT USER
      ================================================
      */

      if (

        url.pathname ===
        "/api/auth/me"

        &&

        request.method ===
        "GET"

      ) {

        return currentUserApi(

          request,

          response

        );

      }


      /*
      ================================================
      LOGOUT
      ================================================
      */

      if (

        url.pathname ===
        "/api/auth/logout"

        &&

        request.method ===
        "POST"

      ) {

        return logoutUser(

          request,

          response

        );

      }


      /*
      ================================================
      MASTER ADMIN PAGE
      ================================================
      */

      if (

        url.pathname ===
        "/admin"

        ||

        url.pathname ===
        "/admin.html"

      ) {

        if (
          authUser.role !==
          "master"
        ) {

          response.writeHead(

            403,

            {

              "Content-Type":
                "text/plain; charset=utf-8",

              "Cache-Control":
                "no-store"

            }

          );


          return response.end(

            "Master access required"

          );

        }


        return servePublicFile(

          response,

          "admin.html"

        );

      }


      /* ADMIN-ONLY BOILER DIAGNOSTICS: READ ONLY */
      if (url.pathname === "/api/boiler-diagnostics") {
        if (authUser.role !== "master") return sendJson(response, { ok: false, error: "Master access required" }, 403);
        if (request.method !== "GET") return sendJson(response, { ok: false, error: "Method not allowed" }, 405);
        const diagnostics = await readPlanksBoilerDiagnostics();
        return sendJson(response, diagnostics, diagnostics.available ? 200 : 502);
      }

      if (url.pathname === "/boiler-diagnostics" || url.pathname === "/boiler-diagnostics.html") {
        if (request.method !== "GET" && request.method !== "HEAD") return sendJson(response,{ok:false,error:"Method not allowed"},405);
        if (authUser.role !== "master") return sendJson(response,{ok:false,error:"Master access required"},403);
        response.setHeader("Cache-Control","no-store");
        return servePublicFile(response,"boiler-diagnostics.html");
      }

      /*
      ================================================
      EMAIL ALARM REGISTER PAGE
      MASTER ONLY
      ================================================
      */

      if (
        url.pathname ===
        "/email-alarm-register"
        ||
        url.pathname ===
        "/email-alarm-register.html"
      ) {

        if (
          authUser.role !==
          "master"
        ) {

          response.writeHead(
            403,
            {
              "Content-Type":
                "text/plain; charset=utf-8",
              "Cache-Control":
                "no-store"
            }
          );


          return response.end(
            "Master access required"
          );

        }


        return servePublicFile(
          response,
          "email-alarm-register.html"
        );

      }


      /*
      ================================================
      MANUAL OVERRIDE AUDIT PAGE
      MASTER ONLY
      ================================================
      */

      if (
        url.pathname ===
        "/manual-override-log"
        ||
        url.pathname ===
        "/manual-override-log.html"
      ) {

        if (
          authUser.role !==
          "master"
        ) {

          response.writeHead(
            403,
            {
              "Content-Type":
                "text/plain; charset=utf-8",
              "Cache-Control":
                "no-store"
            }
          );


          return response.end(
            "Master access required"
          );

        }


        return servePublicFile(
          response,
          "manual-override-log.html"
        );

      }


      /*
      ================================================
      MANUAL OVERRIDE AUDIT API
      MASTER ONLY
      ================================================
      */

      if (
        url.pathname ===
        "/api/manual-override-log"
        &&
        request.method ===
        "GET"
      ) {

        return manualOverrideLogApi(
          request,
          response,
          url
        );

      }


      /*
      ================================================
      LIST USERS
      MASTER ONLY
      ================================================
      */

      if (

        url.pathname ===
        "/api/users"

        &&

        request.method ===
        "GET"

      ) {

        return listUsersApi(

          request,

          response

        );

      }


      /*
      ================================================
      CREATE USER
      MASTER ONLY
      ================================================
      */

      if (

        url.pathname ===
        "/api/users"

        &&

        request.method ===
        "POST"

      ) {

        return createUserApi(

          request,

          response

        );

      }


      /*
      ================================================
      RESET USER PASSWORD
      ================================================
      */

      if (

        url.pathname ===
        "/api/users/password"

        &&

        request.method ===
        "POST"

      ) {

        return resetUserPasswordApi(

          request,

          response

        );

      }


      /*
      ================================================
      ENABLE / DISABLE USER
      ================================================
      */

      if (

        url.pathname ===
        "/api/users/active"

        &&

        request.method ===
        "POST"

      ) {

        return setUserActiveApi(

          request,

          response

        );

      }


      /*
      ================================================
      DELETE USER
      ================================================
      */

      if (

        url.pathname ===
        "/api/users/delete"

        &&

        request.method ===
        "POST"

      ) {

        return deleteUserApi(

          request,

          response

        );

      }



      /*
      ================================================
      EMAIL ALARM RECIPIENT REGISTER
      MASTER ONLY
      ================================================
      */

      if (
        url.pathname ===
        "/api/email-alarms/recipients"
        &&
        (
          request.method ===
          "GET"
          ||
          request.method ===
          "POST"
        )
      ) {

        return emailAlarmRecipientsApi(
          request,
          response
        );

      }


      if (
        url.pathname ===
        "/api/email-alarms/status"
        &&
        request.method ===
        "GET"
      ) {

        return emailAlarmStatusApi(
          request,
          response
        );

      }


      if (
        url.pathname ===
        "/api/email-alarms/test"
        &&
        request.method ===
        "POST"
      ) {

        return emailAlarmTestApi(
          request,
          response
        );

      }


      // Read-only rotary switch diagnostic. No Modbus writes or database changes.
      if (url.pathname === "/api/boiler/planks/rotary" && request.method === "GET") {
        try {
          const [raw, modeRaw] = await Promise.all([readRegister(7495), readRegister(7873)]);
          return sendJson(response, {
            ok: true, register: 7495, unitId: UNIT_ID, raw,
            position: raw === 0 ? "OFF" : raw === 1 ? "ON" : "UNKNOWN",
            modeRegister: 7873, modeRaw,
            mode: modeRaw === 0 ? "AUTO" : modeRaw === 1 ? "MANUAL" : "UNKNOWN"
          });
        } catch (error) {
          return sendJson(response, {ok: false, error: error.message}, 502);
        }
      }

      /*
      ================================================
      PLANKS MANUAL CONTROL STATE
      AUTHENTICATED USERS
      ================================================
      */

      if (
        url.pathname ===
        "/api/boiler/planks"

        &&

        request.method ===
        "GET"
      ) {

        try {

          const controls =
            await readPlanksControlState();


          return sendJson(
            response,
            {
              ok: true,
              unitId: UNIT_ID,
              controls
            }
          );

        }


        catch (
          error
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            502
          );

        }

      }


      /*
      ================================================
      PLANKS MANUAL CONTROL WRITE
      AUTHENTICATED USERS
      STRICT REGISTER ALLOW-LIST
      FC06 ONLY
      AUDITED
      ================================================
      */

      if (
        url.pathname ===
        "/api/boiler/planks/write"
        &&
        request.method ===
        "POST"
      ) {

        let auditControl = "";
        let auditPoint = null;
        let auditOldValue = null;
        let auditRequestedValue = null;


        try {

          const body =
            await readJsonBody(
              request
            );


          const control =
            String(
              body.control || ""
            );


          const point =
            PLANKS_WRITE_POINTS[
              control
            ];


          if (
            !point
          ) {

            return sendJson(
              response,
              {
                ok: false,
                error: "Control is not allowed"
              },
              400
            );

          }


          const value =
            Number(
              body.value
            );


          if (
            !Number.isInteger(
              value
            )
            ||
            value <
              point.min
            ||
            value >
              point.max
          ) {

            return sendJson(
              response,
              {
                ok: false,
                error:
                  `${point.name} must be an integer from ${point.min} to ${point.max}`
              },
              400
            );

          }


          // Fail closed: rotary position may only be written while controller is in MANUAL.
          if (control === "rotaryPosition") {
            const liveMode = await readRegister(7873);
            if (liveMode !== 1) {
              return sendJson(response, {ok:false,error:"Rotary position requires MANUAL mode (7873=1). Current mode: "+liveMode},409);
            }
          }

          auditControl = control;
          auditPoint = point;
          auditRequestedValue = value;


          auditOldValue =
            await readRegister(
              point.register
            );


          await writeSingleRegister(
            point.register,
            value
          );


          const readBack =
            await readRegister(
              point.register
            );


          if (
            readBack !==
            value
          ) {

            const mismatchError =
              `Write sent but read-back mismatch on register ${point.register}: expected ${value}, got ${readBack}`;


            await recordManualOverrideAudit({
              authUser,
              systemKey: "planks",
              systemName: "Planks",
              host: BMS_HOST,
              port: BMS_PORT,
              unitId: UNIT_ID,
              controlKey: control,
              controlName: point.name,
              register: point.register,
              oldValue: auditOldValue,
              requestedValue: value,
              readBackValue: readBack,
              success: false,
              error: mismatchError
            });


            return sendJson(
              response,
              {
                ok: false,
                error: mismatchError
              },
              502
            );

          }


          await recordManualOverrideAudit({
            authUser,
            systemKey: "planks",
            systemName: "Planks",
            host: BMS_HOST,
            port: BMS_PORT,
            unitId: UNIT_ID,
            controlKey: control,
            controlName: point.name,
            register: point.register,
            oldValue: auditOldValue,
            requestedValue: value,
            readBackValue: readBack,
            success: true,
            error: null
          });


          console.log(
            "Planks manual control write:",
            {
              user:
                authUser.username,
              control,
              register:
                point.register,
              oldValue:
                auditOldValue,
              value,
              readBack
            }
          );


          return sendJson(
            response,
            {
              ok: true,
              control,
              name:
                point.name,
              register:
                point.register,
              oldValue:
                auditOldValue,
              value,
              readBack
            }
          );

        }


        catch (
          error
        ) {

          if (
            auditPoint
            &&
            Number.isInteger(
              auditRequestedValue
            )
          ) {

            await recordManualOverrideAudit({
              authUser,
              systemKey: "planks",
              systemName: "Planks",
              host: BMS_HOST,
              port: BMS_PORT,
              unitId: UNIT_ID,
              controlKey: auditControl,
              controlName: auditPoint.name,
              register: auditPoint.register,
              oldValue: auditOldValue,
              requestedValue: auditRequestedValue,
              readBackValue: null,
              success: false,
              error: error.message
            });

          }


          console.error(
            "Planks manual control write failed:",
            error.message
          );


          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            502
          );

        }

      }


      /*
      ================================================
      T-BEAMS READ-ONLY API
      PORT 505 / UNIT 68
      ================================================
      */

      if (
        url.pathname ===
        "/api/tbeams/state"
      ) {

        return sendJson(
          response,
          tBeamsLatest,
          tBeamsLatest.ok
          ?
          200
          :
          503
        );

      }


      if (
        url.pathname ===
        "/api/tbeams/trend"
      ) {

        // Clean only isolated historical Ambient zero dropouts in the live
        // buffer before sending them to the graph. Keep the stored buffer
        // untouched. Recalculate the differential from the repaired Ambient.
        const repairedSamples =
          tBeamsLiveHistory.map(
            (sample, index, samples) => {

              const ambient =
                Number(sample.ambient);

              const previous =
                index > 0
                ? samples[index - 1]
                : null;

              const next =
                index < samples.length - 1
                ? samples[index + 1]
                : null;

              const previousAmbient =
                previous
                ? Number(previous.ambient)
                : null;

              const nextAmbient =
                next
                ? Number(next.ambient)
                : null;

              const isolatedZero =
                ambient === 0 &&
                Number.isFinite(previousAmbient) &&
                Number.isFinite(nextAmbient) &&
                previousAmbient > 5 &&
                nextAmbient > 5 &&
                Math.abs(previousAmbient - nextAmbient) <= 5;

              if (!isolatedZero) {
                return sample;
              }

              const repairedAmbient =
                Number(
                  (
                    (previousAmbient + nextAmbient) / 2
                  ).toFixed(3)
                );

              const concrete =
                Number(sample.in4);

              return {
                ...sample,
                ambient: repairedAmbient,
                diff:
                  Number.isFinite(concrete)
                  ? Number((concrete - repairedAmbient).toFixed(3))
                  : sample.diff
              };

            }
          );

        return sendJson(
          response,
          {
            ok: true,
            sampleIntervalMs:
              LIVE_SAMPLE_MS,
            count:
              repairedSamples.length,
            samples:
              repairedSamples
          }
        );

      }


      if (
        url.pathname ===
        "/api/tbeams/history/range"

        &&

        request.method ===
        "GET"
      ) {

        try {

          const range =
            await queryTBeamsHistoryRange();


          return sendJson(
            response,
            {
              ok: true,
              ...range
            }
          );

        }

        catch (
          error
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            500
          );

        }

      }

      if (
        url.pathname ===
        "/api/tbeams/history"

        &&

        request.method ===
        "GET"
      ) {

        const fromText =
          url.searchParams.get(
            "from"
          );


        const toText =
          url.searchParams.get(
            "to"
          );


        if (
          !fromText
          ||
          !toText
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error:
                "from and to are required"
            },
            400
          );

        }


        const from =
          new Date(
            fromText
          );


        const to =
          new Date(
            toText
          );


        if (
          Number.isNaN(
            from.getTime()
          )
          ||
          Number.isNaN(
            to.getTime()
          )
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error:
                "Invalid date range"
            },
            400
          );

        }


        if (
          from >
          to
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error:
                "From must be before To"
            },
            400
          );

        }


        try {

          const samples =
            await queryTBeamsHistory(
              from,
              to
            );


          return sendJson(
            response,
            {
              ok: true,
              count:
                samples.length,
              from:
                from.toISOString(),
              to:
                to.toISOString(),
              samples
            }
          );

        }

        catch (
          error
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            500
          );

        }

      }

      if (
        url.pathname ===
        "/api/tbeams/stream"
      ) {

        response.writeHead(
          200,
          {
            "Content-Type":
              "text/event-stream",

            "Cache-Control":
              "no-cache, no-transform",

            "Connection":
              "keep-alive",

            "X-Accel-Buffering":
              "no"
          }
        );


        response.write(
          `event: state\ndata: ${JSON.stringify(tBeamsLatest)}\n\n`
        );


        tBeamsStreamClients.add(
          response
        );


        const keepAlive =
          setInterval(
            () => {

              try {

                response.write(
                  ": keepalive\n\n"
                );

              }


              catch {}

            },
            15000
          );


        request.on(
          "close",
          () => {

            clearInterval(
              keepAlive
            );


            tBeamsStreamClients.delete(
              response
            );

          }
        );


        return;

      }


      /*
      ================================================
      T-BEAMS MANUAL CONTROL STATE
      AUTHENTICATED USERS
      PORT 505 / UNIT 68
      ================================================
      */

      if (
        url.pathname ===
        "/api/boiler/tbeams"
        &&
        request.method ===
        "GET"
      ) {

        try {

          const controls =
            await readTBeamsControlState();


          return sendJson(
            response,
            {
              ok: true,
              host: T_BEAMS_HOST,
              port: T_BEAMS_PORT,
              unitId: T_BEAMS_UNIT_ID,
              controls
            }
          );

        }


        catch (
          error
        ) {

          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            502
          );

        }

      }


      if (url.pathname === "/api/boiler/tbeams/rotary" && request.method === "GET") {
        try {
          const modeRaw = await readTBeamsRegister(T_BEAMS_ROTARY_POINTS.rotaryMode.register);
          const raw = await readTBeamsRegister(T_BEAMS_ROTARY_POINTS.rotaryPosition.register);
          return sendJson(response, {
            ok: true,
            modeRaw,
            mode: modeRaw === 0 ? "AUTO" : modeRaw === 1 ? "MANUAL" : "UNKNOWN",
            position: raw === 0 ? "OFF" : "ON"
          });
        } catch (error) {
          return sendJson(response, { ok: false, error: error.message }, 502);
        }
      }

      /*
      ================================================
      T-BEAMS MANUAL CONTROL WRITE
      AUTHENTICATED USERS
      STRICT REGISTER ALLOW-LIST
      FC06 ONLY
      PORT 505 / UNIT 68
      AUDITED
      ================================================
      */

      const isTBeamsRotaryWrite = url.pathname === "/api/boiler/tbeams/rotary/write";
      if (
        (url.pathname === "/api/boiler/tbeams/write" || isTBeamsRotaryWrite)
        &&
        request.method ===
        "POST"
      ) {

        let auditControl = "";
        let auditPoint = null;
        let auditOldValue = null;
        let auditRequestedValue = null;
        let hasRotaryWriteLock = false;


        try {

          const body =
            await readJsonBody(
              request
            );


          const control =
            String(
              body.control || ""
            );


          const points = isTBeamsRotaryWrite ? T_BEAMS_ROTARY_POINTS : T_BEAMS_WRITE_POINTS;
          const point = Object.hasOwn(points, control) ? points[control] : null;


          if (
            !point
          ) {

            return sendJson(
              response,
              {
                ok: false,
                error: "Control is not allowed"
              },
              400
            );

          }


          const value = isTBeamsRotaryWrite ? body.value : Number(body.value);


          if (
            !Number.isInteger(
              value
            )
            ||
            value <
              point.min
            ||
            value >
              point.max
          ) {

            return sendJson(
              response,
              {
                ok: false,
                error:
                  `${point.name} must be an integer from ${point.min} to ${point.max}`
              },
              400
            );

          }


          auditControl = control;
          auditPoint = point;
          auditRequestedValue = value;

          if (isTBeamsRotaryWrite) {
            if (tBeamsRotaryWriteInProgress) {
              return sendJson(response, { ok: false, error: "Another rotary switch command is in progress" }, 409);
            }
            tBeamsRotaryWriteInProgress = true;
            hasRotaryWriteLock = true;
          }

          auditOldValue =
            await readTBeamsRegister(point.register);

          if (isTBeamsRotaryWrite) {
            const mode = control === "rotaryMode"
              ? auditOldValue
              : await readTBeamsRegister(T_BEAMS_ROTARY_POINTS.rotaryMode.register);
            if ((mode !== 0 && mode !== 1) || (control === "rotaryPosition" && mode !== 1)) {
              return sendJson(response, {
                ok: false,
                error: mode === 0 ? "Select MANUAL before changing the rotary switch" : "Controller mode is unknown"
              }, 409);
            }
          }

          await writeSingleRegisterTo(
            T_BEAMS_HOST,
            T_BEAMS_PORT,
            T_BEAMS_UNIT_ID,
            point.register,
            value
          );


          const readBack =
            await readTBeamsRegister(point.register);


          if (
            readBack !==
            value
          ) {

            const mismatchError =
              `Write sent but read-back mismatch on T-Beams Unit ${T_BEAMS_UNIT_ID} register ${point.register}: expected ${value}, got ${readBack}`;


            await recordManualOverrideAudit({
              authUser,
              systemKey: "tbeams",
              systemName: "T-Beams",
              host: T_BEAMS_HOST,
              port: T_BEAMS_PORT,
              unitId: T_BEAMS_UNIT_ID,
              controlKey: control,
              controlName: point.name,
              register: point.register,
              oldValue: auditOldValue,
              requestedValue: value,
              readBackValue: readBack,
              success: false,
              error: mismatchError
            });


            return sendJson(
              response,
              {
                ok: false,
                error: mismatchError
              },
              502
            );

          }


          await recordManualOverrideAudit({
            authUser,
            systemKey: "tbeams",
            systemName: "T-Beams",
            host: T_BEAMS_HOST,
            port: T_BEAMS_PORT,
            unitId: T_BEAMS_UNIT_ID,
            controlKey: control,
            controlName: point.name,
            register: point.register,
            oldValue: auditOldValue,
            requestedValue: value,
            readBackValue: readBack,
            success: true,
            error: null
          });


          console.log(
            "T-Beams manual control write:",
            {
              user:
                authUser.username,
              unitId:
                T_BEAMS_UNIT_ID,
              port:
                T_BEAMS_PORT,
              control,
              register:
                point.register,
              oldValue:
                auditOldValue,
              value,
              readBack
            }
          );


          return sendJson(
            response,
            {
              ok: true,
              control,
              name:
                point.name,
              unitId:
                T_BEAMS_UNIT_ID,
              port:
                T_BEAMS_PORT,
              register:
                point.register,
              oldValue:
                auditOldValue,
              value,
              readBack
            }
          );

        }


        catch (
          error
        ) {

          if (
            auditPoint
            &&
            Number.isInteger(
              auditRequestedValue
            )
          ) {

            await recordManualOverrideAudit({
              authUser,
              systemKey: "tbeams",
              systemName: "T-Beams",
              host: T_BEAMS_HOST,
              port: T_BEAMS_PORT,
              unitId: T_BEAMS_UNIT_ID,
              controlKey: auditControl,
              controlName: auditPoint.name,
              register: auditPoint.register,
              oldValue: auditOldValue,
              requestedValue: auditRequestedValue,
              readBackValue: null,
              success: false,
              error: error.message
            });

          }


          console.error(
            "T-Beams manual control write failed:",
            error.message
          );


          return sendJson(
            response,
            {
              ok: false,
              error: error.message
            },
            502
          );

        }
        finally {
          if (hasRotaryWriteLock) tBeamsRotaryWriteInProgress = false;
        }

      }



      /*
      ================================================
      T-BEAMS HISTORY REPAIR - APPLY CONFIRMED ROLLOVER
      MASTER ONLY. IDEMPOTENT: ONLY VALUES 0 <= x < 15
      INSIDE THE VERIFIED 17-18 SEPTEMBER UTC WINDOWS.
      ================================================
      */
      if (
        url.pathname === "/api/tbeams/history-repair-apply"
        &&
        request.method === "GET"
      ) {

        if (
          authUser.role !== "master"
        ) {
          return sendJson(
            response,
            {
              ok: false,
              error: "Master access required"
            },
            403
          );
        }

        if (
          url.searchParams.get("confirm") !== "FIX_TBEAMS_5_DAYS"
        ) {
          return sendJson(
            response,
            {
              ok: false,
              applied: false,
              error: "Confirmation token required"
            },
            400
          );
        }

        if (
          !db
        ) {
          return sendJson(
            response,
            {
              ok: false,
              applied: false,
              error: "Database not configured"
            },
            500
          );
        }

        const repairWindows = [
          {
            from: "2026-09-17T16:29:00.000Z",
            to: "2026-09-17T23:28:00.000Z"
          },
          {
            from: "2026-09-18T11:22:00.000Z",
            to: "2026-09-18T22:00:00.000Z"
          }
        ];

        const client =
          await db.connect();

        try {

          await client.query("BEGIN");

          const before =
            await client.query(
              `
              SELECT
                id,
                recorded_at,
                tbeams_in
              FROM tbeams_trend_history
              WHERE
                (
                  recorded_at BETWEEN $1 AND $2
                  OR
                  recorded_at BETWEEN $3 AND $4
                )
                AND tbeams_in >= 0
                AND tbeams_in < 15
              ORDER BY recorded_at ASC
              `,
              [
                repairWindows[0].from,
                repairWindows[0].to,
                repairWindows[1].from,
                repairWindows[1].to
              ]
            );

          const updated =
            await client.query(
              `
              UPDATE tbeams_trend_history
              SET tbeams_in = tbeams_in + 65.536
              WHERE
                (
                  recorded_at BETWEEN $1 AND $2
                  OR
                  recorded_at BETWEEN $3 AND $4
                )
                AND tbeams_in >= 0
                AND tbeams_in < 15
              RETURNING
                id,
                recorded_at,
                tbeams_in
              `,
              [
                repairWindows[0].from,
                repairWindows[0].to,
                repairWindows[1].from,
                repairWindows[1].to
              ]
            );

          await client.query("COMMIT");

          return sendJson(
            response,
            {
              ok: true,
              applied: true,
              repairedCount: updated.rowCount,
              expectedCandidateCount: 577,
              windows: repairWindows,
              note: "Only tbeams_in was changed. 65.536C was added to verified wrapped values. The isolated 2026-09-21 zero reading was excluded.",
              firstBefore:
                before.rows.length
                ? {
                    id: before.rows[0].id,
                    timestamp: new Date(before.rows[0].recorded_at).toISOString(),
                    value: Number(before.rows[0].tbeams_in)
                  }
                : null,
              firstAfter:
                updated.rows.length
                ? {
                    id: updated.rows[0].id,
                    timestamp: new Date(updated.rows[0].recorded_at).toISOString(),
                    value: Number(updated.rows[0].tbeams_in)
                  }
                : null
            }
          );

        }

        catch (
          error
        ) {

          try {
            await client.query("ROLLBACK");
          }
          catch {}

          return sendJson(
            response,
            {
              ok: false,
              applied: false,
              error: error.message
            },
            500
          );

        }

        finally {
          client.release();
        }

      }


      /*
      ================================================
      T-BEAMS AMBIENT ZERO-DROPOUT REPAIR - LAST 5 DAYS
      MASTER ONLY. Repairs only isolated 0C rows whose immediate neighbours
      are sane (>5C), close to each other (<=5C), and within 3 minutes.
      Uses linear interpolation and recalculates the differential.
      ================================================
      */
      if (
        url.pathname === "/api/tbeams/repair-ambient-last-5-days"
        &&
        request.method === "GET"
      ) {

        if (
          authUser.role !== "master"
        ) {
          return sendJson(
            response,
            {
              ok: false,
              error: "Master access required"
            },
            403
          );
        }

        if (
          url.searchParams.get("confirm") !== "REPAIR_AMBIENT_5_DAYS"
        ) {
          return sendJson(
            response,
            {
              ok: false,
              applied: false,
              error: "Confirmation token required"
            },
            400
          );
        }

        if (
          !db
        ) {
          return sendJson(
            response,
            {
              ok: false,
              applied: false,
              error: "Database not configured"
            },
            500
          );
        }

        const client =
          await db.connect();

        try {

          await client.query("BEGIN");

          // Lock the candidate rows while we calculate the repair. Only
          // isolated zeroes are touched. Normal ambient history is preserved.
          const candidates =
            await client.query(
              `
              WITH ordered AS (
                SELECT
                  id,
                  recorded_at,
                  ambient,
                  tbeams_concrete,
                  LAG(ambient) OVER (ORDER BY recorded_at) AS prev_ambient,
                  LEAD(ambient) OVER (ORDER BY recorded_at) AS next_ambient,
                  LAG(recorded_at) OVER (ORDER BY recorded_at) AS prev_time,
                  LEAD(recorded_at) OVER (ORDER BY recorded_at) AS next_time
                FROM tbeams_trend_history
                WHERE recorded_at >= NOW() - INTERVAL '5 days' - INTERVAL '2 minutes'
              )
              SELECT *
              FROM ordered
              WHERE
                recorded_at >= NOW() - INTERVAL '5 days'
                AND ambient = 0
                AND prev_ambient > 5
                AND next_ambient > 5
                AND ABS(prev_ambient - next_ambient) <= 5
                AND recorded_at - prev_time <= INTERVAL '3 minutes'
                AND next_time - recorded_at <= INTERVAL '3 minutes'
              ORDER BY recorded_at
              `
            );

          const repaired = [];

          for (
            const row
            of candidates.rows
          ) {

            const repairedAmbient =
              Number(
                (
                  (
                    Number(row.prev_ambient) +
                    Number(row.next_ambient)
                  ) / 2
                ).toFixed(3)
              );

            const concrete =
              Number(row.tbeams_concrete);

            const repairedDiff =
              Number.isFinite(concrete)
              ? Number((concrete - repairedAmbient).toFixed(3))
              : null;

            await client.query(
              `
              UPDATE tbeams_trend_history
              SET
                ambient = $2,
                ambient_concrete_diff = $3
              WHERE id = $1
                AND ambient = 0
              `,
              [
                row.id,
                repairedAmbient,
                repairedDiff
              ]
            );

            repaired.push({
              id: row.id,
              timestamp: new Date(row.recorded_at).toISOString(),
              oldAmbient: 0,
              newAmbient: repairedAmbient,
              previousAmbient: Number(row.prev_ambient),
              nextAmbient: Number(row.next_ambient)
            });

          }

          await client.query("COMMIT");

          return sendJson(
            response,
            {
              ok: true,
              applied: true,
              repairedCount: repaired.length,
              period: "last 5 days",
              method: "isolated zero dropout linear interpolation",
              repaired
            }
          );

        }

        catch (
          error
        ) {

          try {
            await client.query("ROLLBACK");
          }
          catch {}

          return sendJson(
            response,
            {
              ok: false,
              applied: false,
              error: error.message
            },
            500
          );

        }

        finally {
          client.release();
        }

      }


      /*
      ================================================
      CURRENT BMS STATE
      ================================================
      */

      if (
        url.pathname ===
        "/api/state"
      ) {

        return sendJson(

          response,

          latest,

          latest.ok

          ?

          200

          :

          503

        );

      }


      /*
      ================================================
      LIVE TREND
      ================================================
      */

      if (
        url.pathname ===
        "/api/trend"
      ) {

        return sendJson(

          response,

          {

            ok:
              true,

            sampleIntervalMs:
              LIVE_SAMPLE_MS,

            count:
              liveHistory.length,

            samples:
              liveHistory

          }

        );

      }
            /*
      ================================================
      PERMANENT HISTORY
      ================================================
      */

      if (
        url.pathname ===
        "/api/history"
      ) {

        try {

          const fromText =

            url.searchParams.get(
              "from"
            );


          const toText =

            url.searchParams.get(
              "to"
            );


          if (
            !fromText ||
            !toText
          ) {

            return sendJson(

              response,

              {

                ok:
                  false,

                error:
                  "from and to are required"

              },

              400

            );

          }


          const from =

            new Date(
              fromText
            );


          const to =

            new Date(
              toText
            );


          if (

            Number.isNaN(
              from.getTime()
            )

            ||

            Number.isNaN(
              to.getTime()
            )

          ) {

            return sendJson(

              response,

              {

                ok:
                  false,

                error:
                  "Invalid date range"

              },

              400

            );

          }


          if (
            from >
            to
          ) {

            return sendJson(

              response,

              {

                ok:
                  false,

                error:
                  "From must be before To"

              },

              400

            );

          }


          const rows =

            await queryHistory(

              from,

              to

            );


          const samples =

            rows.map(

              row => ({

                timestamp:

                  new Date(
                    row.recorded_at
                  ).toISOString(),

                in1:

                  Number(
                    row.planks_in
                  ),

                in2:

                  Number(
                    row.planks_out
                  ),

                in3:

                  Number(
                    row.ambient
                  ),

                in4:
                  isNov12Transition(row.recorded_at)
                    ? null
                    : Number(row.planks_concrete),

                in5:
                  isNov12Transition(row.recorded_at)
                    ? null
                    : Number(row.planks_tank),

                diff:

                  Number(
                    row.ambient_concrete_diff
                  )

              })

            );


          return sendJson(

            response,

            {

              ok:
                true,

              count:
                samples.length,

              from:
                from.toISOString(),

              to:
                to.toISOString(),

              samples

            }

          );

        }


        catch (
          error
        ) {

          return sendJson(

            response,

            {

              ok:
                false,

              error:
                error.message

            },

            500

          );

        }

      }


      /*
      ================================================
      HISTORY RANGE
      ================================================
      */

      if (
        url.pathname ===
        "/api/history/range"
      ) {

        try {

          const range =

            await getHistoryRange();


          return sendJson(

            response,

            {

              ok:
                true,

              ...range

            }

          );

        }


        catch (
          error
        ) {

          return sendJson(

            response,

            {

              ok:
                false,

              error:
                error.message

            },

            500

          );

        }

      }


      /*
      ================================================
      LOGGER STATUS
      ================================================
      */

      if (
        url.pathname ===
        "/api/logger/status"
      ) {

        return sendJson(

          response,

          {

            ok:
              true,

            databaseConfigured:
              Boolean(db),

            databaseConnected,

            archiveIntervalMinutes:
              HISTORY_INTERVAL_MINUTES,

            lastArchiveAt:

              lastArchiveAt

              ?

              lastArchiveAt.toISOString()

              :

              null,

            nextArchiveAt:

              nextArchiveAt

              ?

              nextArchiveAt.toISOString()

              :

              null,

            lastArchiveError,

            lastTBeamsArchiveAt:

              lastTBeamsArchiveAt

              ?

              lastTBeamsArchiveAt.toISOString()

              :

              null,

            lastTBeamsArchiveError,

            emailConfigured,

            emailConnected,

            emailTo:
              EMAIL_TO,

            emailReportHours:
              EMAIL_REPORT_HOURS,

            lastEmailAt:

              lastEmailAt

              ?

              lastEmailAt.toISOString()

              :

              null,

            nextEmailAt:

              nextEmailAt

              ?

              nextEmailAt.toISOString()

              :

              null,

            lastEmailError

          }

        );

      }


      /*
      ================================================
      EMAIL STATUS
      ================================================
      */

      if (
        url.pathname ===
        "/api/email/status"
      ) {

        return sendJson(

          response,

          {

            ok:
              true,

            configured:
              emailConfigured,

            connected:
              emailConnected,

            recipient:
              EMAIL_TO,

            everyHours:
              EMAIL_REPORT_HOURS,

            lastEmailAt:

              lastEmailAt

              ?

              lastEmailAt.toISOString()

              :

              null,

            nextEmailAt:

              nextEmailAt

              ?

              nextEmailAt.toISOString()

              :

              null,

            lastEmailError

          }

        );

      }


      /*
      ================================================
      MANUAL TEST EMAIL
      ================================================
      */

      if (
        url.pathname ===
        "/api/email/test"
      ) {

        try {

          if (
            !emailTransporter
          ) {

            throw new Error(
              "Email is not configured"
            );

          }


          const to =
            new Date();


          const from =

            new Date(

              to.getTime()

              -

              EMAIL_REPORT_MS

            );


          const rows =

            await queryHistory(

              from,

              to

            );


          const csv =

            buildEmailCsv(
              rows
            );


          await emailTransporter.sendMail({

            from:
              EMAIL_USER,

            to:
              EMAIL_TO,

            subject:
              "Greenair TrendLog - Test Email",

            text:

              `Greenair TrendLog test email.

Stored records attached: ${rows.length}

If you received this email, the automatic 8-hour reporting system is configured correctly.
`,

            attachments: [

              {

                filename:
                  "Greenair_TrendLog_Test.csv",

                content:
                  csv,

                contentType:
                  "text/csv"

              }

            ]

          });


          emailConnected =
            true;


          lastEmailError =
            null;


          return sendJson(

            response,

            {

              ok:
                true,

              message:
                "Test email sent",

              recipient:
                EMAIL_TO,

              rows:
                rows.length

            }

          );

        }


        catch (
          error
        ) {

          emailConnected =
            false;


          lastEmailError =
            error.message;


          return sendJson(

            response,

            {

              ok:
                false,

              error:
                error.message

            },

            500

          );

        }

      }


      /*
      ================================================
      LIVE STATE STREAM
      ================================================
      */

      if (
        url.pathname ===
        "/api/stream"
      ) {

        response.writeHead(

          200,

          {

            "Content-Type":
              "text/event-stream",

            "Cache-Control":
              "no-cache, no-transform",

            "Connection":
              "keep-alive",

            "X-Accel-Buffering":
              "no"

          }

        );


        response.write(

          `event: state\n`

          +

          `data: ${JSON.stringify(latest)}\n\n`

        );


        streamClients.add(
          response
        );


        const keepAlive =

          setInterval(

            () => {

              try {

                response.write(
                  ": keepalive\n\n"
                );

              }

              catch {}

            },

            15000

          );


        request.on(

          "close",

          () => {

            clearInterval(
              keepAlive
            );


            streamClients.delete(
              response
            );

          }

        );


        return;

      }


      /*
      ================================================
      MAIN TRENDLOG PAGE / STATIC FILES
      ================================================
      */

      return serveProtectedStatic(

        request,

        response

      );

    }

  );
/*
==================================================
START SERVER
==================================================
*/

async function startServer() {

  /*
  INITIALISE DATABASE
  */

  await initialiseDatabase();


  /*
  INITIALISE USER / SESSION TABLES
  AND CREATE MASTER ACCOUNT
  */

  await initialiseAuthentication();


  /*
  INITIALISE EMAIL
  */

  await initialiseEmail();


  /*
  START HTTP SERVER
  */

  server.listen(

    PORT,

    "0.0.0.0",

    () => {


      console.log(
        ""
      );


      console.log(
        "GREENAIR TRENDLOG"
      );


      console.log(
        "--------------------------------"
      );


      console.log(

        `BMS: ${BMS_HOST}:${BMS_PORT}`

      );


      console.log(

        `Unit ID: ${UNIT_ID}`

      );


      console.log(
        `T-Beams BMS: ${T_BEAMS_HOST}:${T_BEAMS_PORT}`
      );


      console.log(
        `T-Beams Unit ID: ${T_BEAMS_UNIT_ID}`
      );


      console.log(
        `Email alarm poll: ${ALARM_POLL_MS / 1000} seconds`
      );


      console.log(
        "Alarm points: Planks U69 8115/8117, T-Beams U68 8115/8117"
      );


      console.log(
        "Function: FC03 / READ ONLY"
      );


      console.log(
        "Live BMS poll: 3 seconds"
      );


      console.log(
        "Live trend sample: 15 seconds"
      );


      console.log(
        "Permanent database archive: 1 minute"
      );


      console.log(

        `8-hour email recipient: ${EMAIL_TO}`

      );


      console.log(

        `Email configured: ${emailConfigured}`

      );


      console.log(

        `Dropbox app configured: ${Boolean(DROPBOX_APP_KEY && DROPBOX_APP_SECRET)}`

      );


      console.log(

        `Master username configured: ${Boolean(MASTER_USERNAME)}`

      );


      console.log(

        `Master password configured: ${Boolean(MASTER_PASSWORD)}`

      );


      console.log(

        `Login session duration: ${SESSION_HOURS} hours`

      );


      console.log(
        ""
      );

    }

  );


  /*
  INITIAL BMS POLL
  */

  await pollBms();


  /*
  CONTINUOUS BMS POLLING
  */

  setInterval(

    pollBms,

    POLL_MS

  );


  /*
  CONTINUOUS T-BEAMS POLLING
  */

  await pollTBeams();


  setInterval(
    pollTBeams,
    POLL_MS
  );


  /*
  EMAIL ALARM MONITOR
  Planks Unit 69 and T-Beams Unit 68.
  0 = normal, 1 = alarm.
  */

  setTimeout(
    pollEmailAlarms,
    3000
  );


  setInterval(
    pollEmailAlarms,
    ALARM_POLL_MS
  );


  /*
  FIRST LIVE SAMPLE
  */

  setTimeout(

    saveLiveSample,

    5000

  );


  setTimeout(
    saveTBeamsLiveSample,
    6000
  );


  setInterval(
    saveTBeamsLiveSample,
    LIVE_SAMPLE_MS
  );


  /*
  LIVE 15 SECOND TREND
  */

  setInterval(

    saveLiveSample,

    LIVE_SAMPLE_MS

  );


  /*
  PERMANENT ONE-MINUTE HISTORY
  */

  scheduleNextArchive();


  /*
  AUTOMATIC 8-HOUR EMAIL
  */

  scheduleNextEmail();


  /*
  PERIODIC SESSION CLEANUP
  EVERY 30 MINUTES
  */

  setInterval(

    async () => {

      try {

        if (
          db
        ) {

          await db.query(`

            DELETE FROM app_sessions

            WHERE expires_at <= NOW()

          `);

        }

      }

      catch (
        error
      ) {

        console.error(

          "Session cleanup failed:",

          error.message

        );

      }

    },

    30 *
    60 *
    1000

  );

}


/*
==================================================
START APPLICATION
==================================================
*/

startServer()
  .catch(

    error => {

      console.error(

        "Server startup failed:",

        error

      );


      process.exit(
        1
      );

    }

  );


/*
==================================================
GRACEFUL SHUTDOWN
==================================================
*/

let shuttingDown =
  false;


async function shutdown(
  signal
) {

  if (
    shuttingDown
  ) {

    return;

  }


  shuttingDown =
    true;


  console.log(

    `Greenair TrendLog shutting down (${signal}).`

  );


  /*
  STOP ARCHIVE TIMER
  */

  if (
    archiveTimer
  ) {

    clearTimeout(
      archiveTimer
    );

  }


  /*
  STOP EMAIL TIMER
  */

  if (
    emailTimer
  ) {

    clearTimeout(
      emailTimer
    );

  }


  /*
  CLOSE EMAIL TRANSPORT
  */

  try {

    if (
      emailTransporter
    ) {

      emailTransporter.close();

    }

  }

  catch {}


  /*
  CLOSE HTTP SERVER
  */

  try {

    await new Promise(

      resolve => {

        server.close(
          resolve
        );

      }

    );

  }

  catch {}


  /*
  CLOSE POSTGRES
  */

  try {

    if (
      db
    ) {

      await db.end();

    }

  }

  catch {}


  process.exit(
    0
  );

}


/*
==================================================
PROCESS SIGNALS
==================================================
*/

process.on(

  "SIGTERM",

  () =>
    shutdown(
      "SIGTERM"
    )

);


process.on(

  "SIGINT",

  () =>
    shutdown(
      "SIGINT"
    )

);


/*
==================================================
UNHANDLED ERRORS
==================================================
*/

process.on(

  "unhandledRejection",

  reason => {

    console.error(

      "Unhandled promise rejection:",

      reason

    );

  }

);


process.on(

  "uncaughtException",

  error => {

    console.error(

      "Uncaught exception:",

      error

    );

  }

);
