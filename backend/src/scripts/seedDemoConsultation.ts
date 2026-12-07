// Creates a finished demo consultation with a prescription (by composition) for a
// patient, so the post-consultation medicine flow can be shown without a live
// video call. Run seedCentralCatalogueDemo.ts --apply first.
//
//   npx ts-node src/scripts/seedDemoConsultation.ts --patient <patientUserId>            # dry run
//   npx ts-node src/scripts/seedDemoConsultation.ts --patient <patientUserId> --apply
//   npx ts-node src/scripts/seedDemoConsultation.ts --patient <patientUserId> --reset    # remove it
//
// The patient id is the SuperTokens user id of the demo patient account (the
// `id` of their document in the `patients` container). The app opens the
// prescription at:  /diagnostics-medication?appointmentId=demo-consult-<patientId>
import "dotenv/config";
import { appointmentsContainer } from "../config/cosmos";
import { findCatalogByKey } from "../services/centralCatalogue";
import { medicineKey } from "../utils/pharmacyRouting";

const argv = process.argv.slice(2);
const patientId = argv[argv.indexOf("--patient") + 1];
const APPLY = argv.includes("--apply");
const RESET = argv.includes("--reset");

// What the demo doctor "prescribed": composition, strength, how it is taken, days.
const PRESCRIPTION: { name: string; strength: string; perDay: number; days: number; frequency: string; dosage: string; note: string }[] = [
  { name: "Paracetamol", strength: "500mg", perDay: 3, days: 7, frequency: "Three times Daily", dosage: "1 tablet", note: "21 tablets: 3 packs of 10 at one pharmacy, 2 boxes of 20 at another" },
  { name: "Metformin", strength: "500mg", perDay: 2, days: 30, frequency: "Twice Daily", dosage: "1 tablet", note: "Not stocked in Marina - served from Deira" },
  { name: "Amoxicillin", strength: "500mg", perDay: 3, days: 7, frequency: "Three times Daily", dosage: "1 capsule", note: "Only the Marina pharmacy has it" },
  { name: "Isotretinoin", strength: "20mg", perDay: 1, days: 30, frequency: "Once Daily", dosage: "1 capsule", note: "Nobody near stocks it - shows as unavailable" },
];

async function main() {
  if (!patientId || patientId.startsWith("--")) {
    console.error("Usage: seedDemoConsultation.ts --patient <patientUserId> [--apply | --reset]");
    process.exit(1);
  }
  const id = `demo-consult-${patientId}`;
  if (RESET) {
    await appointmentsContainer.item(id, id).delete().catch(() => {});
    console.log(`Removed ${id}`);
    process.exit(0);
  }

  const medicines: any[] = [];
  for (const [i, p] of PRESCRIPTION.entries()) {
    const cat = await findCatalogByKey(medicineKey(p.name, p.strength));
    if (!cat) { console.error(`Catalogue has no "${p.name} ${p.strength}" - run seedCentralCatalogueDemo.ts --apply first.`); process.exit(1); }
    console.log(`  Rx: ${p.name} ${p.strength} x ${p.perDay * p.days}  — ${p.note}`);
    medicines.push({
      id: `demo-rx-${i + 1}`,
      name: `${p.name} ${p.strength}`,
      catalogId: cat.id, // prescribed by composition: no pharmacy product is picked
      dosage: p.dosage, timing: "After food", frequency: p.frequency,
      instructions: "Take as directed", durationDays: p.days, quantity: p.perDay * p.days,
      contributorDoctorId: "demo-doctor", contributorName: "Dr. Demo",
    });
  }
  // A free-text entry: shown on the prescription, but nothing to order.
  medicines.push({
    id: "demo-rx-custom", name: "Warm honey and ginger drink", dosage: "1 cup", timing: "Empty stomach", frequency: "Twice Daily",
    instructions: "As needed for cough", contributorDoctorId: "demo-doctor", contributorName: "Dr. Demo",
  });

  const now = new Date();
  const doc = {
    id, patientId, doctorId: "demo-doctor", doctorName: "Dr. Demo", doctorSpecialty: "General Practice",
    status: "completed", type: "video", reason: "Demo consultation",
    scheduledAt: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
    paymentAmount: 150, paymentStatus: "paid", createdAt: now.toISOString(), isDemo: true,
    emr: { sections: { assessment: "Demo prescription for the medicine-ordering flow." }, medicines, labs: [], addenda: [] },
  };

  if (!APPLY) { console.log(`DRY RUN - would create ${id} (pass --apply)`); process.exit(0); }
  await appointmentsContainer.items.upsert(doc);
  console.log(`Created ${id}\nOpen in the app:  /diagnostics-medication?appointmentId=${id}`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
