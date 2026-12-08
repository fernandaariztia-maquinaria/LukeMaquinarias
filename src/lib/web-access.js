export const ADMIN_GENERAL_EMAIL = "cristianluke@gmail.com";

export const SPENCE_PROJECT_ID = "a5f2e764-582d-4746-8f73-9f799d6e6a42";
const ANDINA_PROJECT_ID = "59afe319-7567-4552-bd9d-b0d313dd1072";

export function authorizedProjects(email, assignedProject) {
  if (email === ADMIN_GENERAL_EMAIL) return null;
  if (email === "jcovalle@eimontajes.cl") return [SPENCE_PROJECT_ID, ANDINA_PROJECT_ID];
  return assignedProject ? [assignedProject] : [];
}
