import express from "express";
import cors from "cors";
import dotenv from "dotenv";
dotenv.config();
import { MongoClient, ObjectId, ServerApiVersion } from "mongodb";
import Stripe from "stripe";
const stripe = new Stripe(process.env.STPIPE_SECRET);
import crypto from "crypto";

import admin from "firebase-admin";
//import serviceAccount from "./zap-shift-client-firebase-adminsdk.json" with { type: "json" };

//deployement-----https://github.com/ProgrammingHero1/Zap-shift-Resources/blob/main/server-deploy.md
const decoded = Buffer.from(process.env.FB_SERVICE_KEY, "base64").toString(
  "utf8",
);
const serviceAccount = JSON.parse(decoded);

// server run -------------------
const app = express();
const port = process.env.PORT || 3000;

//! generate trackingId create auto-------------
const generateTrackingId = () => {
  return `ZEP-${crypto.randomUUID()}`;
};

//! middleware----------------------------------
app.use(cors());
app.use(express.json());

//! verify firebase token-----------------------
//* firebase Admin SDK-------------
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

//* verify firebase token---------------------------------------
//! verify firebase token----------------------
const verifyFBToken = async (req, res, next) => {
  //console.log("headerss", req?.headers?.authorization);
  try {
    const token = req?.headers?.authorization;
    if (!token) {
      return res.status(401).send({ message: "unauthorized!" });
    }
    const idToken = token.split(" ")[1];
    const decode = await admin.auth().verifyIdToken(idToken);
    //console.log(decode);
    req.decode_email = decode.email;
    next();
  } catch (error) {
    return res.status(401).send({ message: "unauthorized!" });
  }
};

//! databse connected---------------------------
// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(process.env.DATABASE_URL, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    //await client.connect();
    const db = client.db("zap-shift_db");
    const parcelCollection = db.collection("parcels");
    const paymentCollection = db.collection("payments");
    const usersCollection = db.collection("users");
    const ridersCollection = db.collection("riders");
    const trackingsCollection = db.collection("trackings");

    //* middleware admin before allowing admin activity--------------
    //!( verify admin) must be used after verify firebase token middleware------
    const verifyAdmin = async (req, res, next) => {
      const email = req.decode_email;
      const query = { email };
      if (!email) return res.status(401).send({ message: "Unauthorized!" });

      const user = await usersCollection.findOne(query);

      if (!user || user.role !== "admin") {
        return res.status(403).send({ message: "Forbidden!" });
      }
      next();
    };
    //! (veryfy rider) must be used after verify firebase token middleware------
    const verifyRider = async (req, res, next) => {
      const email = req.decode_email;
      const query = { email };
      if (!email) return res.status(401).send({ message: "Unauthorized!" });

      const user = await usersCollection.findOne(query);

      if (!user || user.role !== "rider") {
        return res.status(403).send({ message: "Forbidden!" });
      }
      next();
    };

    //* /tracking/${trackingId}------------------------------------
    //! tracking id generate----------------------------------
    const logTracking = async (trackingId, status) => {
      const log = {
        trackingId,
        status,
        details: status.split("_").join(" "),
        createdAt: new Date(),
      };
      const result = await trackingsCollection.insertOne(log);
      return result;
    };

    //!/ get tracking / ${trackingId}-------------
    app.get("/tracking/:trackingId/log", async (req, res) => {
      const trackingId = req.params.trackingId;
      const query = { trackingId };
      const result = await trackingsCollection.find(query).toArray();
      res.send(result);
    });

    //* rider Collection------------------------------------
    //! user create/insertOne------------------------
    app.post("/rider", verifyFBToken, async (req, res) => {
      const rider = req.body;
      rider.status = "pending";
      rider.createdAt = new Date();
      const result = await ridersCollection.insertOne(rider);
      res.send(result);
    });

    //! get riders-------------------------------
    app.get("/riders", verifyFBToken, async (req, res) => {
      const { status, district, workStatus } = req.query;
      const query = {};
      if (status) {
        query.status = status;
      }
      if (district) {
        query.district = district;
      }
      if (workStatus) {
        query.workStatus = workStatus;
      }

      //console.log(query);
      const result = await ridersCollection.find(query).toArray();
      res.send(result);
    });

    //! get rider dashboard aggregation pipeline---------------
    app.get("/rider/delivery-per-day", async (req, res) => {
      try {
        const email = req.query.email;

        const pipeline = [
          // 1️⃣ Match rider and delivered parcels
          {
            $match: {
              riderEmail: email,
              deliveryStatus: "parcel_delivered",
            },
          },

          // 2️⃣ Optional: Join with trackings collection
          {
            $lookup: {
              from: "trackings",
              localField: "trackingId",
              foreignField: "trackingId",
              as: "parcel_trackings",
            },
          },

          // 3️⃣ Unwind array
          { $unwind: "$parcel_trackings" },

          // 4️⃣ Ensure tracking also delivered
          {
            $match: {
              "parcel_trackings.status": "parcel_delivered",
            },
          },

          // 5️⃣ Group by date
          {
            $group: {
              _id: {
                date: {
                  $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
                },
              },
              count: { $sum: 1 },
            },
          },

          // 6️⃣ Sort by date ascending
          {
            $sort: { "_id.date": 1 },
          },
        ];

        const result = await parcelCollection.aggregate(pipeline).toArray();
        res.send(result);
      } catch (error) {
        console.error(error);
        res.status(500).send({ message: "Server Error" });
      }
    });

    //! update rider + verifyFBToken + verfyAdmin----------
    app.patch(
      "/update-rider/:id",
      verifyFBToken,
      verifyAdmin,
      async (req, res) => {
        const id = req.params.id;
        const status = req.body.status;
        const query = { _id: new ObjectId(id) };
        const update = {
          $set: { status: status, workStatus: "available" },
        };
        const result = await ridersCollection.updateOne(query, update);

        /* user role => rider updated----------- */
        if (status === "approved") {
          const email = req.body.email;
          const query = { email };
          const update = {
            $set: {
              role: "rider",
            },
          };
          const userUpdate = await usersCollection.updateOne(query, update);
          res.send(userUpdate);
        }
        res.send(result);
      },
    );

    //! rider delete --------------------------------------------
    app.delete("/rider-delete/:id", verifyFBToken, async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };

      const riderDelete = await ridersCollection.deleteOne(query);
      res.send(riderDelete);
    });

    //* user Collection-----------------------------------------
    //! user create/insertOne------------------------
    app.post("/user", async (req, res) => {
      const newUser = req.body;
      const email = newUser.email;
      newUser.role = "user";
      newUser.createAt = new Date();

      const userExigingEmail = await usersCollection.findOne({ email });
      if (userExigingEmail) {
        return res.status(409).json({ message: "Email is exiting!" });
      }
      const result = await usersCollection.insertOne(newUser);
      res.send(result);
    });

    //! get users all-----------------------------
    app.get("/users", verifyFBToken, async (req, res) => {
      const searchText = req.query.searchText;
      const query = {};
      if (searchText) {
        //query.displayName = { $regex: searchText, $options: "i" };
        query.$or = [
          { displayName: { $regex: searchText, $options: "i" } },
          { email: { $regex: searchText, $options: "i" } },
        ];
      }

      const result = await usersCollection
        .find(query)
        .sort({ createAt: -1 })
        .toArray();
      res.send(result);
    });

    //! get user dashboard aggregation pipeline---------------
    app.get("/user/delivery-status-stats", async (req, res) => {
      try {
        const email = req.query.email;
        if (!email) return res.status(400).send({ message: "Email required" });

        const pipeline = [
          { $match: { senderEmail: email } },
          { $group: { _id: "$deliveryStatus", count: { $sum: 1 } } },
        ];

        const result = await parcelCollection.aggregate(pipeline).toArray();
        res.send(result);
      } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Server error" });
      }
    });

    app.get("/user/delivery-per-day", async (req, res) => {
      try {
        const email = req.query.email;
        if (!email) return res.status(400).send({ message: "Email required" });

        const pipeline = [
          {
            $match: { senderEmail: email, deliveryStatus: "parcel_delivered" },
          },
          {
            $group: {
              _id: {
                date: {
                  $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
                },
              },
              count: { $sum: 1 },
            },
          },
          { $sort: { "_id.date": 1 } },
        ];

        const result = await parcelCollection.aggregate(pipeline).toArray();
        res.send(result);
      } catch (err) {
        console.error(err);
        res.status(500).send({ message: "Server error" });
      }
    });

    //! user role update verifyFBToken + verfyAdmin---------------------
    app.patch(
      "/user-update/:id",
      verifyFBToken,
      verifyAdmin,
      async (req, res) => {
        const id = req.params.id;
        const roleInfo = req.body;
        const query = { _id: new ObjectId(id) };
        const update = {
          $set: {
            role: roleInfo.role,
          },
        };

        const result = await usersCollection.updateOne(query, update);
        res.send(result);
      },
    );

    //! get user id find user-------------------------
    app.get("/single-users/:id", async (req, res) => {});

    //! get user email find role-------------------------
    app.get("/user-single/:email/role", verifyFBToken, async (req, res) => {
      const email = req.params.email;
      const query = { email };
      const user = await usersCollection.findOne(query);
      res.send({ role: user?.role || "user" });
    });

    //* payment related apis-----------------------------------------
    //! new payment post--------------------------
    app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const amount = parseInt(paymentInfo.cost) * 100;
      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "usd",
              unit_amount: amount,
              product_data: {
                name: paymentInfo?.parcelName,
              },
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        customer_email: paymentInfo?.senderEmail,
        metadata: {
          parcelId: paymentInfo?.parcelId,
          parcelName: paymentInfo.parcelName,
          trackingId: paymentInfo.trackingId,
        },
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancel`,
      });
      //console.log(session);
      res.send({ url: session.url });
    });

    //* payment related apis-------------------------------------
    //! payment success and retrieve post-----------------
    app.patch("/payment-success", async (req, res) => {
      const sessionId = req.query.session_id;
      //console.log("session_id", sessionId);
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      //console.log(session);

      //* transactionId is not find duplicated--
      const transactionId = session.payment_intent;
      const query = { transactionId: transactionId };
      const paymentExist = await paymentCollection.findOne(query);
      if (paymentExist) {
        return res.send({
          success: true,
          message: "Already exists!",
          transactionId,
          trackingId: paymentExist.trackingId,
        });
      }

      // rackingId generate funtion use-----------------
      const trackingId = session.metadata.trackingId;

      //* update parcelCollection ----------
      if (session.payment_status === "paid") {
        const id = session.metadata.parcelId;
        const query = { _id: new ObjectId(id) };
        //console.log(query)
        const update = {
          $set: {
            paymentStatus: "paid",
            deliveryStatus: "pending-pickup",
          },
        };
        const result = await parcelCollection.updateOne(query, update);

        //* paymentCollection create-insertOne and post---
        const payment = {
          parcelId: session.metadata.parcelId,
          amount: session.amount_total / 100,
          currency: session.currency,
          customerEmail: session.customer_email,
          parcelName: session.metadata.parcelName,
          paymentStatus: session.payment_status,
          transactionId: session.payment_intent,
          trackingId: trackingId,
          paidAt: new Date(),
        };

        const paymentResult = await paymentCollection.insertOne(payment);

        /* logTracking --> trackingId generate--------- */
        logTracking(trackingId, "parcel_paid");

        return res.send({
          success: true,
          modifyParcel: result,
          trackingId: trackingId,
          transactionId: session.payment_intent,
          paymentInfo: paymentResult,
        });
      }

      return res.send({ success: true });
    });

    //* payment related apis----------------------------------------------------
    //! payment history relate apis---------------------
    app.get("/get-payments", verifyFBToken, async (req, res) => {
      const email = req.query.email;
      //console.log("headers", req.headers);
      const query = {};
      if (email) {
        query.customerEmail = email;
        if (email !== req.decode_email) {
          return res.status(403).send({ message: "Forbidden" });
        }
      }
      const result = await paymentCollection
        .find(query)
        .sort({ paidAt: -1 })
        .toArray();
      res.send(result);
    });

    //! Old payment post------------------------------------------------
    /*   app.post("/create-checkout-session", async (req, res) => {
      const paymentInfo = req.body;
      const amount = parseInt(paymentInfo.cost) * 100;

      const session = await stripe.checkout.sessions.create({
        line_items: [
          {
            price_data: {
              currency: "USD",
              unit_amount: amount,
              product_data: {
                name: paymentInfo.parcelName,
              },
            },
            quantity: 1,
          },
        ],
        customer_email: paymentInfo.senderEmail,
        mode: "payment",
        metadata: {
          parcelId: paymentInfo.parcelId,
        },
        success_url: `${process.env.SITE_DOMAIN}/dashboard/payment-success`,
        cancel_url: `${process.env.SITE_DOMAIN}/dashboard/payment-cancel`,
      });

      console.log("session: ", session);
      res.send({ url: session.url });
    }); */

    //* parcel-----------------------------------------
    //! parcel create--------------------------------------------------
    app.post("/parcel", async (req, res) => {
      const parcel = req.body;
      parcel.createdAt = new Date();

      const trackingId = generateTrackingId();
      parcel.trackingId = trackingId;

      logTracking(trackingId, "parcel_created");

      const result = await parcelCollection.insertOne(parcel);
      res.send(result);
    });

    //! parcel get all----------------------------------------------
    app.get("/parcels", async (req, res) => {
      const query = {};
      const { email, deliveryStatus } = req.query;
      //const email = req.query.email;
      if (email) {
        query.senderEmail = email;
      }

      if (deliveryStatus) {
        query.deliveryStatus = deliveryStatus;
      }

      const options = { sort: { createAt: -1 } };
      const result = await parcelCollection.find(query, options).toArray();
      res.send(result);
    });

    //! one get parcel--------------------------------------------
    app.get("/single-parcel/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await parcelCollection.findOne(query);
      res.send(result);
    });

    //! TODO : rename this to be specitic like parel/:id/assign-----------
    app.get("/parcel/rider", async (req, res) => {
      const { riderEmail, deliveryStatus } = req.query;
      const query = {};

      if (riderEmail) {
        query.riderEmail = riderEmail;
      }

      if (deliveryStatus !== "parcel_delivered") {
        // query.deliveryStatus = { $in: ["driver_assigned", "rider_arriving"] };
        query.deliveryStatus = { $nin: ["parcel_delivered"] };
      } else {
        query.deliveryStatus = deliveryStatus;
      }

      const cursor = parcelCollection.find(query);
      const result = await cursor.toArray();
      res.send(result);
    });

    //! get parcels admin aggregation pipeline---------------
    app.get(
      "/parcels/delivery-status/stats/aggregation/pipeline",
      async (req, res) => {
        const pipeline = [
          {
            $group: {
              _id: "$deliveryStatus",
              count: { $sum: 1 },
            },
          },
          {
            $project: {
              status: "$_id",
              count: 1,
              //_id: 0,
            },
          },
        ];

        const result = await parcelCollection.aggregate(pipeline).toArray();
        res.send(result);
      },
    );

    //! update paracel----------------------------------------------
    app.patch("/update-parcel/:id", async (req, res) => {
      const { riderName, riderEmail, riderId, trackingId } = req.body;
      const id = req.params.id;
      //parcel update-----------------------------
      const query = { _id: new ObjectId(id) };
      const update = {
        $set: {
          riderId: riderId,
          riderName: riderName,
          riderEmail: riderEmail,
          deliveryStatus: "driver_assinged",
        },
      };

      await parcelCollection.updateOne(query, update);

      // rider update------------------
      const riderQuery = { _id: new ObjectId(riderId) };
      const riderUpdate = {
        $set: {
          workStatus: "in_delivery",
        },
      };
      const riderResult = await ridersCollection.updateOne(
        riderQuery,
        riderUpdate,
      );

      //logTracking-----> trackingId generate-------------
      logTracking(trackingId, "driver_assinged");

      res.send(riderResult);
    });

    //! update parcel deliveryStatus------------------
    app.patch("/parcel/:id/status", async (req, res) => {
      const { deliveryStatus, riderId, trackingId } = req.body;
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: {
          deliveryStatus: deliveryStatus,
        },
      };
      const result = await parcelCollection.updateOne(query, updateDoc);

      /* upste rider wordStatus-------------- */
      if (deliveryStatus === "parcel_delivered") {
        const query = { _id: new ObjectId(riderId) };
        const updateRider = {
          $set: {
            workStatus: "available",
          },
        };

        await ridersCollection.updateOne(query, updateRider);
      }

      //logTracking-----> trackingId generate-------------
      logTracking(trackingId, deliveryStatus);

      res.send(result);
    });

    //! parcel delete------------------------------
    app.delete("/parcel-delete/:id", async (req, res) => {
      const id = req.params.id;
      let query = { _id: new ObjectId(id) };
      const result = await parcelCollection.deleteOne(query);
      res.send(result);
    });

    //! route  end---------------------------------
    await client.db("admin").command({ ping: 1 });
    console.log("MongoDB is connected ✅");
  } finally {
    //await client.close();
  }
}
run().catch(console.dir);

app.listen(port, () => {
  console.log(`Server is running port ${port} ✅`);
});
