import assert from "node:assert/strict";
import { beforeEach, describe, it, mock, skip } from "node:test";
import kinesisEvent from "./fixtures/kinesisEvent.fixture.js";
import errorParser from "../lambda/util/errorParser.js";
import { ERROR_THRESHOLD, storeEvents } from "../lambda/index.js";
import config from "../test/test-config.json" with { type: 'json' };

const SHOW_LOGS = false;

const date = new Date("2016-03-24").toISOString();

async function invoke(event, dynamo, post, prod, today) {
  const logger = SHOW_LOGS
    ? {
        error: console.error,
        log: console.log
      }
    : {
        error: console.error,
        log: () => {}
      };

  return await storeEvents({
    config,
    event,
    dynamo,
    post,
    isoDate: date,
    isProd: !!prod,
    today,
    logger
  });
}

const today = new Date();

const updateItemParams = (success, stageName) => ({
  ExpressionAttributeValues: {
    ":count": { N: "1" },
    ":message": { S: "message" },
    ":status": { S: success ? "success" : "error" },
    ":time": { S: date }
  },
  Key: { frontId: { S: "myFront" }, stageName: { S: stageName } },
  ReturnValues: "ALL_NEW",
  TableName: "codeTableName",
  UpdateExpression:
    "SET actionTime=:time, statusCode=:status, messageText=:message ADD errorCount :count"
});

const updateItemResponse = (overThreshold, stageName) => ({
  Attributes: {
    errorCount: {
      N: overThreshold ? ERROR_THRESHOLD + 1 : ERROR_THRESHOLD - 1
    },
    messageText: { S: "someMessage" },
    frontId: { S: "someFrontId" },
    stageName: { S: stageName }
  }
});

const getItemResponse = (
  affectedFronts,
  lastSeen = today.valueOf().toString(),
  error = false
) => {
  let response = {
    Item: {
      lastSeen: { N: lastSeen },
      affectedFronts: { SS: affectedFronts }
    }
  };
  if (error) response.error = { S: "error" };
  return response;
};

const promisify = (returnedValue, success = true) =>
  new Promise((resolve, reject) => {
    const resolution = success ? resolve : reject;
    resolution(returnedValue);
  });

const mockedDynamoClient = (overThreshold = true, stageName) => ({
  updateItem: () => promisify(updateItemResponse(overThreshold, stageName)),
  getItem: () => promisify(getItemResponse()),
  putItem: () => promisify({ putItemResponse: true })
});

const dynamoUpdateForErrors = frontId => ({
  Attributes: {
    stageName: { S: "live" },
    statusCode: { S: "success" },
    frontId: { S: frontId },
    errorCount: { N: "4" },
    messageText: { S: "error" }
  }
});

describe("handler", () => {
  it("error with parenthesis is parsed correctly", () => {
    const topLevelError = "Some(my.test.error: error)";
    const error = topLevelError + " There was an error";
    const parsedError = errorParser.parse(error);
    assert.equal(parsedError, topLevelError);
  });

  it("error without parenthesis gets parsed correctly", () => {
    const error = " There was an error";
    const parsedError = errorParser.parse(error);
    assert.equal(parsedError, error);
  });

  describe("storeEvents", () => {
    let updateItemSpy;
    let getItemSpy;
    let putItemSpy;
    let postSpy;
    let dynamo;

    beforeEach(() => {
      dynamo = mockedDynamoClient(true, "live");
      updateItemSpy = mock.method(dynamo, "updateItem");
      getItemSpy = mock.method(dynamo, "getItem");
      postSpy = mock.fn();
    });

    it("front pressed correctly is stored correctly", async () => {
      await invoke(kinesisEvent.withoutError, dynamo, mock.fn(), false, today);
      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(true, "draft")],
      );
    });

    it("front pressed error is stored correctly", async () => {
      await invoke(kinesisEvent.withError, dynamo, mock.fn(), false, today);

      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(false, "draft")],
      );
    });

    it("alert PagerDuty when error count is above threshold on PROD and live", async () => {
      dynamo = mockedDynamoClient(true, "live");
      dynamo.getItem = mock.fn(() =>
        promisify(
          getItemResponse(
            ["someFront"],
            new Date().setMinutes(today.getMinutes() - 60).toString()
          )
        )
      );
      getItemSpy = mock.method(dynamo, "getItem");
      updateItemSpy = mock.method(dynamo, "updateItem");
      getItemSpy = mock.method(dynamo, "getItem");

      await invoke(
        kinesisEvent.withoutError,
        dynamo,
        postSpy,
        true,
        today
      ).catch(err => console.error(err));

      assert.deepEqual(
        getItemSpy.mock.calls[0].arguments,
        [{
          Key: { error: { S: "someMessage" } },
          TableName: "codeErrTableName"
        }]
      );

      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(true, "draft")],
      );

      assert.equal(postSpy.mock.callCount(), 1);
      const postParamsBody = JSON.parse(postSpy.mock.calls[0].arguments[0].body);
      assert.equal(postParamsBody.event_type, "trigger");
      assert.equal(
        postSpy.mock.calls[0].arguments[0].url,
        "https://events.pagerduty.com/generic/2010-04-15/create_event.json"
      );
    });

    it("does not alert PagerDuty on CODE even when error count is above threshold", () => {
      invoke(kinesisEvent.withoutError, dynamo, postSpy, false, today);

      assert.equal(getItemSpy.mock.callCount(), 0);
      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(true, "draft")],
      );
      assert.equal(postSpy.mock.callCount(), 0);
    });

    it("does not get items if error count is below threshold", () => {
      invoke(kinesisEvent.withoutError, dynamo, postSpy, false, today);

      assert.equal(getItemSpy.mock.callCount(), 0);

      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(true, "draft")],
      );

      assert.equal(postSpy.mock.callCount(), 0);
    });

    it("does not alert PagerDuty on DRAFT even when error count is above threshold", () => {
      invoke(kinesisEvent.withoutError, dynamo, postSpy, false, today);

      assert.equal(postSpy.mock.callCount(), 0);
      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(true, "draft")],
      );
    });

    it("alert PagerDuty when seeing a new error", async () => {
      dynamo.getItem = mock.fn(() => promisify({}, true));
      dynamo.putItem = mock.fn(() => promisify({}, false));
      getItemSpy = mock.method(dynamo, "getItem");
      putItemSpy = mock.method(dynamo, "putItem");

      await invoke(kinesisEvent.withoutError, dynamo, postSpy, true, today);

      assert.equal(updateItemSpy.mock.callCount(), 1);
      assert.deepEqual(
        updateItemSpy.mock.calls[0].arguments,
        [updateItemParams(true, "draft")],
      );
      assert.ok(getItemSpy.mock.callCount() > 0);
      assert.equal(putItemSpy.mock.callCount(), 1);
      assert.partialDeepStrictEqual(
        putItemSpy.mock.calls[0].arguments,
        [{
          Item: {
            affectedFronts: { SS: ["someFrontId"] },
            error: { S: "someMessage" },
            lastSeen: { N: today.valueOf().toString() }
          },
          TableName: "codeErrTableName"
        }],
      );

      assert.partialDeepStrictEqual(
        postSpy.mock.calls[0].arguments,
        [{
          url:
            "https://events.pagerduty.com/generic/2010-04-15/create_event.json"
        }],
      );
      assert.partialDeepStrictEqual(
        JSON.parse(postSpy.mock.calls[0].arguments[0].body),
        {
          service_key: "pagerdutyKey",
          event_type: "trigger",
          incident_key: "someMessage",
          description: "Front someFrontId failed pressing"
        },
      );
    });

    it("alert PagerDuty when seeing an old error", async () => {
      dynamo.getItem = mock.fn(() =>
        promisify({
          Item: {
            error: { S: "error" },
            lastSeen: { N: new Date().setMinutes(today.getMinutes() - 120) },
            affectedFronts: { SS: [] }
          }
        })
      );
      getItemSpy = mock.method(dynamo, "getItem");

      dynamo.updateItem = mock.fn(() =>
        promisify(dynamoUpdateForErrors("someFront1"))
      );
      updateItemSpy = mock.method(dynamo, "updateItem");

      await invoke(kinesisEvent.withoutError, dynamo, postSpy, true, today);

      assert.equal(getItemSpy.mock.callCount(), 1);
      assert.equal(postSpy.mock.callCount(), 1);
      const postSpyCallBody = JSON.parse(postSpy.mock.calls[0].arguments[0].body);

      assert.partialDeepStrictEqual(
        postSpyCallBody,
        {
          event_type: "trigger",
          description: "Front someFront1 failed pressing"
        },
      );

      assert.equal(updateItemSpy.mock.callCount(), 2);
      assert.partialDeepStrictEqual(
        updateItemSpy.mock.calls[0].arguments[0],
        {
          TableName: "codeTableName"
        },
      );
      assert.partialDeepStrictEqual(
        updateItemSpy.mock.calls[1].arguments[0].AttributeUpdates.lastSeen,
        {
          Action: "PUT",
          Value: { N: today.valueOf().toString() }
        },
      );
      assert.partialDeepStrictEqual(
        updateItemSpy.mock.calls[1].arguments[0],
        {
          Key: { error: { S: "error" } }
        },
      );
    });

    skip("Alerts to PagerDuty if error has been seen recently", async () => {
      dynamo.getItem = mock.fn(() =>
        promisify(getItemResponse([], today.valueOf().toString(), true))
      );
      getItemSpy = mock.method(dynamo, "getItem");
      dynamo.updateItem = mock.fn(() =>
        promisify(dynamoUpdateForErrors("someFront2"))
      );
      updateItemSpy = mock.method(dynamo, "updateItem");

      await invoke(kinesisEvent.withoutError, dynamo, postSpy, true, today);

      assert.equal(getItemSpy.mock.callCount(), 1);
      assert.equal(postSpy.mock.callCount(), 1);

      assert.equal(updateItemSpy.mock.callCount(), 2);
      assert.partialDeepStrictEqual(
        updateItemSpy.mock.calls[1].arguments[0],
        {
          Key: { error: { S: "error" } }
        },
      );
      assert.partialDeepStrictEqual(
        updateItemSpy.mock.calls[1].arguments[0],
        {
          AttributeUpdates: {
            lastSeen: {
              Value: { N: today.valueOf().toString() }
            }
          }
        },
      );
    });

    it("Record frontId when error reoccurs", async () => {
      dynamo.updateItem = mock.fn(() =>
        promisify(dynamoUpdateForErrors("someFront3"))
      );
      updateItemSpy = mock.method(dynamo, "updateItem");

      dynamo.getItem = mock.fn(() =>
        promisify(getItemResponse(["testFront"], today.valueOf().toString()))
      );
      getItemSpy = mock.method(dynamo, "getItem");

      await invoke(kinesisEvent.withoutError, dynamo, postSpy, true, today);

      const secondCall = updateItemSpy.mock.calls[1].arguments[0];
      assert.equal(updateItemSpy.mock.callCount(), 2);
      assert.partialDeepStrictEqual(
        secondCall,
        {
          AttributeUpdates: {
            affectedFronts: {
              Value: {
                SS: ["testFront", "someFront3"]
              }
            }
          }
        },
      );
    });

    it("Discard old affected fronts if error is stale", async () => {
      dynamo.updateItem = mock.fn(() =>
        promisify(dynamoUpdateForErrors("newBrokenFront"))
      );
      updateItemSpy = mock.method(dynamo, "updateItem");

      dynamo.getItem = mock.fn(() =>
        promisify(
          getItemResponse(
            ["staleBrokenFront"],
            new Date().setMinutes(today.getMinutes() - 60).toString(),
            true
          )
        )
      );

      getItemSpy = mock.method(dynamo, "getItem");

      await invoke(kinesisEvent.withoutError, dynamo, postSpy, true, today);

      const secondCall = updateItemSpy.mock.calls[1].arguments[0];

      assert.equal(updateItemSpy.mock.callCount(), 2);
      assert.partialDeepStrictEqual(
        secondCall,
        {
          AttributeUpdates: {
            affectedFronts: {
              Value: {
                SS: ["newBrokenFront"]
              }
            }
          }
        },
      );
    });
  });
});
