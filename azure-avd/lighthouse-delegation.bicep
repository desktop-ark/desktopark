// ============================================================================
// Azure Lighthouse delegation -- the customer's FIRST step
//
// This is what a customer deploys into THEIR subscription to let us manage
// their AVD estate. It is the front door of onboarding.
//
// WHY LIGHTHOUSE INSTEAD OF A SERVICE PRINCIPAL + SECRET:
//   * We store NO credential. Nothing to leak, rotate, or lose.
//   * The customer sees exactly which roles they granted, at which scope, and
//     can revoke the whole delegation themselves from the portal.
//   * Access is granted to identities in OUR tenant, so staff changes are
//     handled on our side without ever touching the customer's directory.
//
// SCOPE: subscription. The customer must be an Owner (or User Access
// Administrator) on the subscription to create a delegation.
//
// HOW THE CUSTOMER RUNS IT: never by CLI. This template is published at a
// public HTTPS URL and linked from our app as a "Deploy to Azure" button:
//   https://portal.azure.com/#create/Microsoft.Template/uri/<url-encoded-json-url>
// The portal renders a normal review-and-create form. The template contains no
// secrets, so publishing it is safe.
//
// NOTE: Lighthouse covers ARM (Azure resources) ONLY. Reading the customer's
// users and groups for the assignment picker is Microsoft Graph, which is a
// SEPARATE admin-consent flow. Two consents, by design.
// ============================================================================

targetScope = 'subscription'

// ---------------------------------------------------------------------------
// Parameters
//
// Everything here is filled in by OUR app when it generates the button URL --
// the customer should never have to type any of it.
// ---------------------------------------------------------------------------

@description('Name the customer will see for this delegation in their portal.')
param offerName string = 'Desktopark AVD Management'

@description('Description shown alongside the delegation in the customer portal.')
param offerDescription string = 'Lets Desktopark inventory, power-manage and provision Azure Virtual Desktop resources in this subscription.'

@description('OUR Entra tenant ID -- the tenant being granted access.')
param managedByTenantId string

@description('''
Object ID of the identity in OUR tenant that receives access.

Strongly prefer an Entra GROUP over an individual user or service principal:
adding or removing staff is then a group membership change on our side, with no
customer-side redeployment. Lighthouse grants are per-principal and updating them
means the customer redeploys.
''')
param principalId string

@description('Label shown to the customer for the principal above. Make it recognisable -- they will audit it.')
param principalDisplayName string = 'Desktopark Platform'

@description('''
Built-in role definition IDs granted at subscription scope.

Defaults are the least-privilege set for AVD management:
  * Desktop Virtualization Contributor -- host pools, app groups, workspaces
  * Virtual Machine Contributor        -- create / start / stop session hosts
  * Reader                             -- see everything else for inventory

VERIFY these GUIDs against Microsoft's built-in roles list before publishing to
a real customer. A wrong GUID fails the deployment on the customer's screen,
which is the worst possible first impression.

Lighthouse forbids Owner, and any role with write access to role assignments,
from being delegated -- so this set cannot be widened much even if we wanted to.
''')
param roleDefinitionIds array = [
  '082f0a83-3be5-4ba1-904c-961cca79b387' // Desktop Virtualization Contributor
  '9980e02c-c2be-4d73-94e8-173b1dc7cf3c' // Virtual Machine Contributor
  'acdd72a7-3385-48ef-bd42-f606fba81ae7' // Reader
]

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

var authorizations = [
  for roleId in roleDefinitionIds: {
    principalId: principalId
    principalIdDisplayName: principalDisplayName
    roleDefinitionId: roleId
  }
]

// Deterministic names so a re-deploy converges rather than stacking duplicates.
var registrationName = guid(offerName, managedByTenantId, principalId)

// ---------------------------------------------------------------------------
// Registration definition -- describes WHO gets WHAT
// ---------------------------------------------------------------------------

resource registrationDefinition 'Microsoft.ManagedServices/registrationDefinitions@2022-10-01' = {
  name: registrationName
  properties: {
    registrationDefinitionName: offerName
    description: offerDescription
    managedByTenantId: managedByTenantId
    authorizations: authorizations
  }
}

// ---------------------------------------------------------------------------
// Registration assignment -- binds that definition to THIS subscription
// ---------------------------------------------------------------------------

resource registrationAssignment 'Microsoft.ManagedServices/registrationAssignments@2022-10-01' = {
  name: registrationName
  properties: {
    registrationDefinitionId: registrationDefinition.id
  }
}

// ---------------------------------------------------------------------------
// Outputs
//
// Our app polls for the delegation to appear rather than reading these -- the
// customer never copies a value back to us, which is the whole point.
// ---------------------------------------------------------------------------

output delegatedSubscriptionId string = subscription().subscriptionId
output registrationDefinitionId string = registrationDefinition.id
output grantedRoleCount int = length(roleDefinitionIds)
