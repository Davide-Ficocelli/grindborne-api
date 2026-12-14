import pool from "../config/db.js";
import updateRow from "../utils/updateRow.js";

// Importing types
import {
  type QuestInDb,
  type NewQuest,
  type UpdatedQuest,
} from "../types/quest.js";

// --- GENERAL CRUD MODEL FUNCTIONS ---

// Gets a quest based on its id
// FIX: added deleted_at IS NULL to ignore soft-deleted rows
export const getQuestByIdModel = async (
  questId: string,
): Promise<QuestInDb | null> => {
  const result = await pool.query<QuestInDb>(
    "SELECT * FROM quests WHERE id = $1 AND deleted_at IS NULL",
    [questId],
  );
  return result.rows[0] ?? null;
};

// Gets all quests based on user's id
// NOTE: `is_failed` must be part of the SELECT list. The frontend uses it to
// hide failed quests from the quest log and to decide which action buttons
// to show; without it the field always arrives as undefined.
export const getQuestsByUserIdModel = async (
  userId: string,
): Promise<QuestInDb[] | null> => {
  const result = await pool.query<QuestInDb>(
    "SELECT quests.id, quests.users_id, quests.name, quests.description, quests.icon, quests.is_rewardable, quests.estimated_time, quests.actual_time, quests.is_tracked, quests.is_completed, quests.is_failed FROM quests JOIN users ON quests.users_id = users.id WHERE quests.users_id = $1 AND quests.deleted_at IS NULL",
    [userId],
  );
  return result.rows.length ? result.rows : null;
};

// Creates a quest
export const createNewQuestModel = async (
  questObj: NewQuest & { id: string },
): Promise<QuestInDb | null> => {
  const result = await pool.query<QuestInDb>(
    "INSERT INTO quests (id, users_id, name, description, icon, is_rewardable, estimated_time) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *",
    [
      questObj.id,
      questObj.users_id,
      questObj.name,
      questObj.description,
      questObj.icon,
      questObj.is_rewardable,
      questObj.estimated_time,
    ],
  );
  return result.rows[0] ?? null;
};

// Updates a specific quest by id
export const updateQuestModel = async (
  questId: string,
  questObj: UpdatedQuest,
  isUserAction: boolean = false,
): Promise<QuestInDb | null> => {
  const { query, values } = updateRow(
    "quests",
    questId,
    questObj,
    "No parameters for quest update were provided",
    isUserAction,
  );

  const result = await pool.query<QuestInDb>(query, values);
  return result.rows[0] ?? null;
};

// Softs deletes a specific quest by id
export const softDeleteQuestModel = async (
  questId: string,
): Promise<QuestInDb | null> => {
  const result = await pool.query<QuestInDb>(
    "UPDATE quests SET deleted_at = NOW() WHERE id = $1 RETURNING *",
    [questId],
  );
  return result.rows[0] ?? null;
};

// --- BUSINESS LOGIC MODEL FUNCTIONS ---

// Tracks a quest
export const trackQuestModel = async (
  questId: string,
): Promise<QuestInDb | null> => {
  const result = await pool.query<QuestInDb>(
    "UPDATE quests SET is_tracked = true, tracked_at = NOW() WHERE id = $1 RETURNING *",
    [questId],
  );
  return result.rows[0] ?? null;
};

// Adds attributes related to the quest in the join table
export const addAttributesToQuestModel = async (
  valuePlaceholders: any[],
  values: string[],
): Promise<{ quests_id: string; attributes_id: string }[]> => {
  const result = await pool.query(
    `INSERT INTO quests_attributes (quests_id, attributes_id) VALUES ${valuePlaceholders.join(", ")} RETURNING *`,
    values,
  );
  return result.rows[0] ?? null;
};

/**
 * Removes ALL the attributes related to the quest in the join table.
 * Returns how many associations were removed.
 *
 */
export const removeAttributesFromQuestModel = async (
  questId: string,
): Promise<number> => {
  const result = await pool.query(
    "DELETE FROM quests_attributes WHERE quests_id = $1",
    [questId],
  );
  return result.rowCount ?? 0;
};

/**
 * Replaces the WHOLE set of attributes related to the quest in the join table.
 * WHY one operation: "replace the set" covers every case (first assignment,
 * attributes changed, same attributes sent again, attributes kept from a previous
 * rewardable period) without comparing old and new lists.
 * WHY a transaction: it is two statements (delete + insert). Without a transaction
 * a failure in the insert (e.g. an attribute id that does not exist) would leave the
 * quest with NO attributes. With it, either everything changes or nothing does.
 */
export const replaceAttributesOfQuestModel = async (
  questId: string,
  attributesIds: string[],
): Promise<void> => {
  // A transaction must run on ONE connection, so we take a client from the pool
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM quests_attributes WHERE quests_id = $1", [
      questId,
    ]);
    // One insert per attribute: a quest has only a few attributes, so a plain
    // loop is easier to read than building a multi-valued query
    for (const attributeId of attributesIds) {
      await client.query(
        "INSERT INTO quests_attributes (quests_id, attributes_id) VALUES ($1, $2)",
        [questId, attributeId],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    // ALWAYS give the connection back, or the pool would run out of clients
    client.release();
  }
};
