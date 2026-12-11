// Importing types
import type ServiceValidation from "../types/serviceValidation.js";
import {
  type NewQuest,
  type QuestInDb,
  type UpdatedQuest,
} from "../types/quest.js";

// Importing constants
import { STARTING_GRACE_PERIOD_IN_DAYS } from "../config/globals.js";

// Importing functions
import { nanoid } from "nanoid";
import preventIdor from "../utils/preventIdor.js";
import {
  getQuestByIdModel,
  getQuestsByUserIdModel,
  updateQuestModel,
  createNewQuestModel,
  addAttributesToQuestModel,
  trackQuestModel,
  softDeleteQuestModel,
  removeAttributesFromQuestModel,
  replaceAttributesOfQuestModel,
} from "../models/questsModel.js";
import { assignXpToAttrsAndUserService } from "../services/attributesService.js";
import { assignStartingDecayDateToAttributeModel } from "../models/attributesModel.js";
import {
  calculateDatesDiffHelper,
  calculateQuestTotalXPHelper,
  validateQuestToBeCompletedHelper,
  type DataForXp,
} from "../shared/questsHelpers.js";
import toUTCDate from "../utils/toUTCDate.js";

// File index

/*
|
| --- GENERAL CRUD SERVICE FUNCTIONS ---
|
| --- BUSINESS LOGIC SERVICE FUNCTIONS ---
|
*/

// ─────────────────────────────────────────────
// --- GENERAL CRUD SERVICE FUNCTIONS ---
// ─────────────────────────────────────────────

// Gets quest by its quest id
export const getQuestByIdService = async (
  questId: string,
  userId: string,
): Promise<ServiceValidation> => {
  // Get quest by id
  const quest = await getQuestByIdModel(questId);

  // If quest wasn't found return an error message
  if (!quest) return { ok: false, status: 404, message: "Quest not found" };

  // Prevent IDOR
  const { isIdorDetected, status, message } = preventIdor(
    userId,
    quest.users_id,
  );

  if (isIdorDetected)
    return { ok: false, status: status ?? 0, message: message ?? "" };

  // If everything went well then return a successfull response along with the data
  return {
    ok: true,
    status: 200,
    message: "Quest fetched successfully",
    data: quest,
  };
};

// Gets quest by user's id
export const getQuestsByUserIdService = async (
  userId: string,
): Promise<ServiceValidation> => {
  // Get quests by user id
  const userQuests = await getQuestsByUserIdModel(userId);

  // DECISION: same reasoning as getAttributesByUserIdService. An empty
  // list means "this user has no quests yet", which is a perfectly valid
  // state for a fresh account. Returning 404 would force every consumer
  // to special-case it and would surface as a red error in the UI.
  if (!userQuests || userQuests.length === 0)
    return {
      ok: true,
      status: 200,
      message: "User has no quests yet",
      data: [],
    };

  // Prevent IDOR
  const { isIdorDetected, status, message } = preventIdor(
    userId,
    (userQuests[0] as QuestInDb)?.users_id,
  );

  // Use both the preventIdor function and a more in depth check
  if (isIdorDetected || userQuests.some((q) => q.users_id !== userId))
    return { ok: false, status: status ?? 0, message: message ?? "" };

  // If everything went well then return a successfull response along with the data
  return {
    ok: true,
    status: 200,
    message: "Quest fetched successfully",
    data: userQuests,
  };
};

// Updates a quest
export const updateQuestService = async (
  attributes_ids: string[] | undefined,
  questId: string,
  userId: string,
  updatedQuestProps: UpdatedQuest,
): Promise<ServiceValidation> => {
  // Get the quest to be updated first
  const questToBeUpdated = await getQuestByIdModel(questId);

  // Handle case in which the quest to be updated is null
  if (!questToBeUpdated)
    return {
      ok: false,
      status: 404,
      message: "Quest to be updated not found",
    };

  // Get quest owner id
  const questOwnerId = questToBeUpdated.users_id;

  // Prevent IDOR

  const { isIdorDetected, status, message } = preventIdor(
    userId,
    questOwnerId as string,
  );

  if (isIdorDetected)
    return { ok: false, status: status ?? 0, message: message ?? "" };

  // ------ BEGIN QUEST TO BE UPDATED VALIDATION ------

  /**
   * Quest to be updated validation.
   * WHY: This validation is required because quest update with no validation may cause business logic violation
   * for instance, quests being changed to non-rewardable but attributes are still involved or quests being updated
   * when they're tracked, completed or failed
   */

  // ------ Begin handling cases where update isn't allowed ------

  /**
   * Do not allow quest update if the quest is being tracked and it's not completed
   * WHY: should the user be allowed to update a tracked quest, that would mean nothing would
   * impede them to cheat and deliberately change the value of say the estimated time and get more xp out of it
   */
  if (!questToBeUpdated.is_completed && questToBeUpdated.is_tracked)
    return {
      ok: false,
      status: 400,
      message: "Unable to update quest, quest is being tracked",
    };

  /**
   * Do not allow quest update if the quest has been previously completed
   * WHY: should the user be allowed to edit a completed quest, they would be able to
   * directly alterate the end outcome of that quest and quests history statements
   */
  if (questToBeUpdated.is_completed)
    return {
      ok: false,
      status: 400,
      message: "Unable to update quest, quest is completed",
    };

  /**
   * Do not allow quest update if the quest has been previously failed
   * WHY: same reasoning as for completed quests
   */
  if (questToBeUpdated.is_failed)
    return {
      ok: false,
      status: 400,
      message: "Unable to update quest, quest is failed",
    };

  /**
   * Do not allow quest update if the quest has been previously soft-deleted
   * WHY: updating a deleted quest makes no sense. An update attempt in this case is less likely
   * to come from the frontend by a legitimate user
   * NOTE: getQuestByIdModel already ignores soft-deleted rows (so a deleted quest is answered
   * with 404 above); this check is kept as defense in depth in case that model filter changes.
   */
  if (questToBeUpdated.deleted_at)
    return {
      ok: false,
      status: 400,
      message: "Unable to update quest, quest is deleted",
    };

  // ------ End handling cases where update isn't allowed ------

  // ------ Begin handling cases where update is invalid ------

  /**
   * Values the quest will have AFTER this update.
   * WHY: the request is a partial update (every Joi field is optional), so a missing field
   * means "keep the current value", NOT "false/empty". Validating only the request body
   * would treat a rename-only request as "the quest becomes non-rewardable".
   */
  const willBeRewardable =
    updatedQuestProps.is_rewardable ?? questToBeUpdated.is_rewardable;
  // Not `??`: null is an explicit "remove the estimated time", only a missing
  // field (undefined) means "keep the current value"
  const willHaveEstimatedTime =
    updatedQuestProps.estimated_time !== undefined
      ? updatedQuestProps.estimated_time
      : questToBeUpdated.estimated_time;

  if (willBeRewardable) {
    // Rewardable quests must have an estimated time
    if (!willHaveEstimatedTime)
      return {
        ok: false,
        status: 400,
        message: "Rewardable quests must have an estimated time",
      };

    /**
     * A quest that BECOMES rewardable must receive its attributes in this same request
     * WHY (business rule): the user is forced to choose at least one attribute. Attributes kept
     * from a previous rewardable period are not enough, the user must confirm them.
     */
    const becomesRewardable =
      !questToBeUpdated.is_rewardable && updatedQuestProps.is_rewardable;
    const areAttrsMissing =
      attributes_ids === undefined || attributes_ids.length === 0;

    if (becomesRewardable && areAttrsMissing)
      return {
        ok: false,
        status: 400,
        message: "Rewardable quests must have at least one attribute id",
      };

    // A quest that already was rewardable may omit the list (= keep its attributes),
    // but if it sends one it cannot be empty
    if (attributes_ids !== undefined && attributes_ids.length === 0)
      return {
        ok: false,
        status: 400,
        message: "Rewardable quests must have at least one attribute id",
      };
  } else if (attributes_ids !== undefined && attributes_ids.length > 0) {
    // Same rule as quest creation: non-rewardable quests cannot be given attributes
    return {
      ok: false,
      status: 400,
      message: "Non-rewardable quests cannot have attributes",
    };
  }

  // ------ End handling cases where update is invalid ------

  // ------ END QUEST TO BE UPDATED VALIDATION ------

  /**
   * Update the quests_attributes table if required
   * WHY: without this step, involved attributes wouldn't be registered or changed on the quest
   * causing the app to work with inconsistent and incorrect data.
   * Only when the client sent a new list (otherwise the attributes stay as they are).
   * When the quest becomes non-rewardable nothing is removed here on purpose: the associations
   * are kept and removed only when the quest is tracked (see trackQuestService).
   * Done BEFORE updating the quest: if the attributes change fails, the quest is left untouched;
   * the opposite order could leave a rewardable quest without attributes (nobody would get its XP).
   */
  if (willBeRewardable && attributes_ids !== undefined)
    await replaceAttributesOfQuestModel(questId, attributes_ids);

  // Update quest and save the result
  const updatedQuest = await updateQuestModel(questId, updatedQuestProps, true);

  // Handling case in which updated quest is null
  if (!updatedQuest)
    return {
      ok: false,
      status: 500,
      message: "Something went wrong while updating the quest",
    };

  // Return successful state
  return {
    ok: true,
    status: 200,
    message: "Quest updated successfully",
    data: updatedQuest,
  };
};

// Soft-deletes a quest
export const softDeleteQuestService = async (
  questId: string,
  userId: string,
): Promise<ServiceValidation> => {
  const questToBeDeleted = await getQuestByIdModel(questId);

  if (!questToBeDeleted)
    return {
      ok: false,
      status: 404,
      message: "Quest to be soft-deleted not found",
    };

  const { isIdorDetected, status, message } = preventIdor(
    userId,
    questToBeDeleted.users_id as string,
  );
  if (isIdorDetected)
    return { ok: false, status: status ?? 0, message: message ?? "" };

  const deletedQuest = await softDeleteQuestModel(questId);

  if (!deletedQuest)
    return {
      ok: false,
      status: 500,
      message: "Something went wrong while soft-deleting the quest",
    };

  return {
    ok: true,
    status: 200,
    message: "Quest soft-deleted successfully",
    data: deletedQuest,
  };
};

// Creates a new quest
export const createNewQuestService = async (
  attributes_ids: string[],
  isTracked: boolean,
  questObj: NewQuest,
) => {
  // Generate nanoid
  const id = nanoid();

  // Validating new quest request
  if (questObj.is_rewardable) {
    // If attributes_id is either not an array or an empty one stop execution
    if (!Array.isArray(attributes_ids) || attributes_ids.length === 0)
      return {
        ok: false,
        status: 400,
        message: "Rewardable quests must have at least one attribute id",
      };
    // If there's no estimated time, stop execution
    else if (!questObj.estimated_time)
      return {
        ok: false,
        status: 400,
        message: "Rewardable quests must have an estimated time",
      };
  }
  // if not rewardable, there must be NO attributes
  else if (
    !questObj.is_rewardable &&
    Array.isArray(attributes_ids) &&
    attributes_ids.length > 0
  )
    return {
      ok: false,
      status: 400,
      message: "Non-rewardable quests cannot have attributes",
    };

  // Once all validations are passed, create the new quest in the db
  const newQuest = await createNewQuestModel({ id, ...questObj });

  if (!newQuest)
    return {
      ok: false,
      status: 500,
      message: "Something went wrong while creating a new quest",
    };

  // If the client asked to track the quest upon creation then it's done now
  let questToReturn = newQuest;

  if (isTracked) {
    const trackedQuest = await trackQuestService(
      newQuest.id,
      newQuest.users_id,
    );
    if (!trackedQuest.ok)
      return {
        ok: trackedQuest.ok,
        status: trackedQuest.status,
        message: trackedQuest.message,
        data: trackedQuest.data,
      };
    questToReturn = trackedQuest.data as QuestInDb;
  }

  // Populates the join table quests_attributes with both quests and attributes' ids
  // But only if the quest is rewardable
  if (questObj.is_rewardable) {
    const { ok, status, message } = await addAttributesToQuestService(
      (newQuest as QuestInDb).id,
      attributes_ids,
    );

    if (!ok) return { ok, status, message };
  }

  return {
    ok: true,
    status: 201,
    message: "Quest successfully created",
    data: questToReturn,
  };
};

// ─────────────────────────────────────────────
// --- BUSINESS LOGIC SERVICE FUNCTIONS ---
// ─────────────────────────────────────────────

// Tracks an existing quest
export const trackQuestService = async (questId: string, userId: string) => {
  // Get quest to be tracked by its id
  const questToBeTracked = await getQuestByIdModel(questId);

  // If quest wasn't found return an error message
  if (!questToBeTracked)
    return { ok: false, status: 404, message: "Quest to be tracked not found" };

  // Prevent IDOR
  const { isIdorDetected, status, message } = preventIdor(
    userId,
    questToBeTracked.users_id,
  );

  if (isIdorDetected)
    return { ok: false, status: status ?? 0, message: message ?? "" };

  // Do not allow quest tracking if this is already completed
  if (questToBeTracked.is_completed)
    return {
      ok: false,
      status: 400,
      message: "Unable to track quest, quest is completed",
      data: questToBeTracked,
    };

  // Do not allow quest tracking if this is already being tracked
  if (questToBeTracked.is_tracked)
    return {
      ok: false,
      status: 400,
      message: "Unable to track quest, quest is already being tracked",
      data: questToBeTracked,
    };

  // Do not allow quest tracking if this is already failed
  // WHY: a failed quest has is_tracked = false (see failQuestService), so without this check it
  // would look like a quest "not tracked yet" and could be tracked again, bringing a failed
  // quest back in progress. A failed quest can only be viewed.
  if (questToBeTracked.is_failed)
    return {
      ok: false,
      status: 400,
      message: "Unable to track quest, quest is failed",
      data: questToBeTracked,
    };

  // Flag the quest as tracked in the database
  const trackedQuest = await trackQuestModel(questId);

  // Handle case in which tracked quest is null
  if (!trackedQuest)
    return {
      ok: false,
      status: 500,
      message: "Something went wrong while trying to track thr quest",
    };

  /**
   * Remove the involved attributes of a quest without rewards
   * WHY (business rule): when the user turns rewards off while editing, the attributes are KEPT
   * (the user could turn rewards on again before starting). They are removed only when the
   * quest starts being tracked with rewards still off, because from then on it is "in progress"
   * and can no longer be edited, so those attributes would never be used again.
   * Done after tracking: if this cleanup failed, the leftover rows would be harmless
   * (a non-rewardable quest gives no XP to attributes).
   */
  if (!trackedQuest.is_rewardable)
    await removeAttributesFromQuestModel(questId);

  // If everything went well then return a successfull response along with the data
  return {
    ok: true,
    status: 200,
    message: "Quest tracked successfully",
    data: trackedQuest,
  };
};

// Adds attributes to a specific quest upon creation
const addAttributesToQuestService = async function (
  questId: string,
  attributes_ids: string[],
): Promise<ServiceValidation> {
  if (!attributes_ids || attributes_ids.length === 0)
    return {
      ok: false,
      status: 400,
      message: "Invalid attributes were provided",
    };

  // Let's build a multi-valued query: INSERT INTO quest_attributes(quest_id, attribute_id) VALUES ($1, $2),...
  const values: any[] = [];
  const valuePlaceholders: string[] = [];

  attributes_ids.forEach((attrId, idx) => {
    // for each pair quest/attribute we add two parameters
    const baseIndex = idx * 2;
    valuePlaceholders.push(`($${baseIndex + 1}, $${baseIndex + 2})`);
    values.push(questId, attrId);
  });

  // Perform the true attributes addition operation
  const addedAttr = await addAttributesToQuestModel(valuePlaceholders, values);

  // Prevent attribute addition to quest from failing silently
  if (!addedAttr)
    return {
      ok: false,
      status: 500,
      message: "Something went wrong while adding attributes to quest",
    };

  // Return a successful result if everything went well
  return {
    ok: true,
    status: 201,
    message: "Attributes were added to quest successfully",
  };
};

// Completes a quest
export const completeQuestService = async (
  questId: string,
  userId: string,
): Promise<ServiceValidation> => {
  // Get quest to be completed
  const questToBeCompleted = await getQuestByIdModel(questId);

  // If quest to be completed wasn't found then stop execution
  if (!questToBeCompleted)
    return {
      ok: false,
      status: 404,
      message: "Quest to be completed was not found",
    };

  // Get quest validation results
  const { ok, status, message, data } = await validateQuestToBeCompletedHelper(
    questToBeCompleted,
    userId,
  );

  // If quest validation failed then stop execution
  if (!ok) return { ok, status: status ?? 0, message: message ?? "" };

  // Get quest's is_rewardable and estimated_time value
  const { is_rewardable, estimated_time, tracked_at } = questToBeCompleted;

  // Validate quest
  let result;
  // If is not rewardable then just mark the quest as completed and stop the tracking.
  // The actual time is calculated here too: it only needs `tracked_at`, which
  // always exists because only tracked quests can be completed.
  if (!is_rewardable) {
    const actual_time = calculateDatesDiffHelper(
      new Date(),
      tracked_at as Date,
    );

    result = await updateQuestModel(questId, {
      is_tracked: false,
      is_completed: true,
      completed_at: new Date(),
      estimated_time: estimated_time as number | null,
      actual_time,
    });

    // Handle case in which result is null
    if (!result)
      return {
        ok: false,
        status: 500,
        message: "A problem occured while completing the quest",
      };

    return {
      ok: true,
      status: 200,
      message: "Quest successfully completed",
      data: result,
    };
  }
  // If quest is rewardable calculate total xp and actual time
  else if (is_rewardable) {
    // Calculate the actual time spent to complete the quest
    const completed_at = new Date();
    const actual_time = calculateDatesDiffHelper(
      completed_at,
      tracked_at as Date,
    );

    // Get necessary data for total xp reward calculation
    const { userLevel, attributesToQuestLvls, userAttributesLvls } =
      data as DataForXp;

    // Handle case in which one of the pieces of data is null
    if (!userLevel || !attributesToQuestLvls || !userAttributesLvls)
      return {
        ok: false,
        status: 500,
        message: "Something went wrong while determining xp",
      };

    // Calculate total xp reward for quest
    const questTotalXp: number = calculateQuestTotalXPHelper(
      userLevel,
      attributesToQuestLvls,
      userAttributesLvls,
      estimated_time as number,
      actual_time,
    );

    // Assign xp to involved attributes in the quest
    const {
      ok,
      status,
      message,
      data: userData,
    } = await assignXpToAttrsAndUserService(questId, questTotalXp, userId);

    // If xp assignment went wrong stop execution
    if (!ok) return { ok, status, message };

    // Get today's date
    const today = toUTCDate(new Date());

    // Calculate starting decay date by adding the grace period
    const startingDecayDate = new Date(today);
    startingDecayDate.setDate(today.getDate() + STARTING_GRACE_PERIOD_IN_DAYS);

    // Assign a starting decay date to all involved attributes if they don't already have one
    await assignStartingDecayDateToAttributeModel(startingDecayDate);

    // Update the quest data accordingly
    result = await updateQuestModel(questId, {
      is_completed: true,
      is_tracked: false,
      completed_at: new Date(),
      estimated_time: estimated_time as number,
      total_xp: questTotalXp,
      actual_time: actual_time,
    });

    // Handle case in which result is null
    if (!result)
      return {
        ok: false,
        status: 500,
        message: "A problem occured while completing the quest",
      };

    // Return successful message if everything went as expected
    return {
      ok: true,
      status: 200,
      message: "Quest completed successfully",
      data: { quest: result, userData },
    };
  } else
    return {
      ok: false,
      status: 500,
      message: "Something went wrong during quest completion",
    };
};

// Fails a quest
export const failQuestService = async (
  questId: string,
  userId: string,
): Promise<ServiceValidation> => {
  // Get quest to be failed by its id
  const questToBeFailed = await getQuestByIdModel(questId);

  // If quest wasn't found return an error message
  if (!questToBeFailed)
    return { ok: false, status: 404, message: "Quest to be failed not found" };

  // Prevent IDOR
  const { isIdorDetected, status, message } = preventIdor(
    userId,
    questToBeFailed.users_id,
  );

  if (isIdorDetected)
    return { ok: false, status: status ?? 0, message: message ?? "" };

  // Do not allow quest failing if this is already completed
  if (questToBeFailed.is_completed)
    return {
      ok: false,
      status: 400,
      message: "Unable to fail quest, quest is completed",
      data: questToBeFailed,
    };

  // Do not allow quest failing if this is not being tracked
  if (!questToBeFailed.is_tracked)
    return {
      ok: false,
      status: 400,
      message: "Unable to fail quest, quest is not being tracked",
      data: questToBeFailed,
    };

  // Do not allow quest failing if this is already failed
  if (questToBeFailed.is_failed)
    return {
      ok: false,
      status: 400,
      message: "Unable to fail quest, quest is already failed",
      data: questToBeFailed,
    };

  // Update the quest to be failed
  const failedQuest = await updateQuestModel(questId, {
    is_tracked: false,
    is_failed: true,
    failed_at: new Date(),
  });

  // Handle case in which failed quest is null
  if (!failedQuest)
    return {
      ok: false,
      status: 500,
      message: "Something went wrong while trying to fail the quest",
    };

  // If everything went well then return a successfull response along with the data
  return {
    ok: true,
    status: 200,
    message: "Quest failed successfully",
    data: failedQuest,
  };
};
