import sqlite3 from "sqlite3";
import { open, Database } from "sqlite";

import path from "path";
import { RelayerConfig } from "../config/index.js";
import { RelayerDatabase } from "../types/db.types.js";
import {
  RequestStatus,
  WithdrawalPayload,
} from "../interfaces/relayer/request.js";
import { createModuleLogger } from "../logger/index.js";


const logger = createModuleLogger(Sqlite);
function Sqlite() {}; // XXX: Dummy function to instantiate the logger 

/**
 * Class representing an SQLite database for managing relayer requests.
 */
export class SqliteDatabase implements RelayerDatabase {
  /** Path to the SQLite database file. */
  private dbPath: string | undefined = undefined;

  /** Indicates whether the database has been initialized. */
  private _initialized: boolean = false;

  /** Database connection instance. */
  private db!: Database<sqlite3.Database, sqlite3.Statement>;

  /** SQL statement for creating the requests table. */
  private createTableRequest = `
CREATE TABLE IF NOT EXISTS requests (
    id UUID PRIMARY KEY,
    timestamp INTEGER NOT NULL,
    request JSON,
    status TEXT CHECK(status IN ('BROADCASTED', 'FAILED', 'RECEIVED')) NOT NULL,
    txHash TEXT,
    error TEXT
);
`;

  /** Relays that were mined and reverted, used to stop free resubmission loops. */
  private createTableRelayReverts = `
CREATE TABLE IF NOT EXISTS relay_reverts (
    chain_id INTEGER NOT NULL,
    nullifier TEXT NOT NULL,
    timestamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS relay_reverts_lookup ON relay_reverts (chain_id, nullifier, timestamp);
`;

  /**
   * Initializes the database with the given path.
   */
  constructor() {
  }

  /**
   * Getter for the database initialization status.
   *
   * @returns {boolean} - Whether the database is initialized.
   */
  get initialized(): boolean {
    return this._initialized;
  }

  /**
   * Initializes the database connection and creates necessary tables.
   *
   * @returns {Promise<void>} - A promise that resolves when initialization is complete.
   */
  async init(): Promise<void> {
    if (!this.dbPath) {
      const config = await new RelayerConfig().fullConfig();
      this.dbPath = path.resolve(config.sqlite_db_path);
    }
    try {
      this.db = await open({
        driver: sqlite3.Database,
        filename: this.dbPath,
      });
      await this.db.run(this.createTableRequest);
      await this.db.exec(this.createTableRelayReverts);
    } catch (error) {
      logger.error(`sqlite_init_error: ${error}`);
    }
    this._initialized = true;
    logger.debug("sqlite db initialized");
  }

  /**
   * Inserts a new request record into the database.
   *
   * @param {string} requestId - Unique ID for the request.
   * @param {number} timestamp - Timestamp of the request.
   * @param {WithdrawalPayload} req - The withdrawal payload associated with the request.
   * @returns {Promise<void>} - A promise that resolves when the request is stored.
   */
  async createNewRequest(
    requestId: string,
    timestamp: number,
    req: WithdrawalPayload,
  ): Promise<void> {
    const strigifiedPayload = JSON.stringify(req, replacer);
    // Store initial request
    await this.db.run(
      `
      INSERT INTO requests (id, timestamp, request, status)
      VALUES (?, ?, ?, ?)
    `,
      [requestId, timestamp, strigifiedPayload, RequestStatus.RECEIVED],
    );
  }

  /**
   * Updates a request record with broadcast status and transaction hash.
   *
   * @param {string} requestId - The ID of the request.
   * @param {string} txHash - The transaction hash.
   * @returns {Promise<void>} - A promise that resolves when the update is complete.
   */
  async updateBroadcastedRequest(
    requestId: string,
    txHash: string,
  ): Promise<void> {
    // Update database
    await this.db.run(
      `
      UPDATE requests
      SET status = ?, txHash = ?
      WHERE id = ?
    `,
      [RequestStatus.BROADCASTED, txHash, requestId],
    );
  }

  /**
   * Updates a request record with failed status and error message.
   *
   * @param {string} requestId - The ID of the request.
   * @param {string} errorMessage - The error message.
   * @returns {Promise<void>} - A promise that resolves when the update is complete.
   */
  async updateFailedRequest(
    requestId: string,
    errorMessage: string,
  ): Promise<void> {
    // Update database with error
    await this.db.run(
      `
      UPDATE requests
      SET status = ?, error = ?
      WHERE id = ?
    `,
      [RequestStatus.FAILED, errorMessage, requestId],
    );
  }

  async recordRelayRevert(chainId: number, nullifierHash: string, timestamp: number): Promise<void> {
    await this.db.run(
      `INSERT INTO relay_reverts (chain_id, nullifier, timestamp) VALUES (?, ?, ?)`,
      [chainId, nullifierHash, timestamp],
    );
  }

  async pruneOlderThan(before: number): Promise<{ requests: number; reverts: number }> {
    const requests = await this.db.run(`DELETE FROM requests WHERE timestamp < ?`, [before]);
    const reverts = await this.db.run(`DELETE FROM relay_reverts WHERE timestamp < ?`, [before]);
    return { requests: requests.changes ?? 0, reverts: reverts.changes ?? 0 };
  }

  async countRelayReverts(chainId: number, nullifierHash: string, since: number): Promise<number> {
    const row = await this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM relay_reverts WHERE chain_id = ? AND nullifier = ? AND timestamp >= ?`,
      [chainId, nullifierHash, since],
    );
    return row?.count ?? 0;
  }
}

/**
 * Custom JSON replacer function to handle BigInt serialization.
 *
 * @param {string} key - The JSON key.
 * @param {unknown} value - The JSON value.
 * @returns {unknown} - The transformed value.
 */
function replacer(key: string, value: unknown) {
  return typeof value === "bigint" ? { $bigint: value.toString() } : value;
}
