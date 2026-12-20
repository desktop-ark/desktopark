// ============================================================================
// AVD landing zone -- host pool + app group + workspace + RBAC
//
// This is the DAY-0 artifact: the one-time, structural deployment that makes a
// resource group ready to host desktops. It is deliberately idempotent -- running
// it again with the same parameters converges rather than duplicating.
//
// WHY IaC HERE BUT NOT FOR SESSION HOSTS:
//   A usable host pool spans four objects across two ARM resource providers, and
//   a half-failed imperative sequence leaves an orphaned pool nobody can join or
//   see. That wants one atomic, re-runnable unit. Session hosts are the opposite
//   -- they churn constantly, so they are a day-2 operation driven by our job
//   queue (see session-hosts.bicep, which our code invokes per batch).
//
// SCOPE: resource group. Deploy into a resource group that already exists.
//
//   az deployment group create \
//     -g rg-avd -f landing-zone.bicep -p @landing-zone.params.json
// ============================================================================

targetScope = 'resourceGroup'

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

@description('Short prefix for all AVD object names, e.g. "avd". Lowercase alphanumeric.')
@minLength(3)
@maxLength(11)
param namePrefix string

@description('''
AVD METADATA region -- where host pool / app group / workspace metadata lives.
This is NOT where session host VMs run; those may sit in another region.
IMMUTABLE once the host pool exists: changing it means delete + recreate, so it
also fixes the data residency of AVD service metadata. Choose deliberately.
''')
param location string = resourceGroup().location

@description('Pooled = many users share hosts. Personal = one desktop bound per user.')
@allowed([
  'Pooled'
  'Personal'
])
param hostPoolType string = 'Pooled'

@description('Personal pools must use Persistent. Pooled pools balance across hosts.')
@allowed([
  'BreadthFirst'
  'DepthFirst'
  'Persistent'
])
param loadBalancerType string = 'BreadthFirst'

@description('Max concurrent sessions per session host. Forced to 1 for Personal pools.')
@minValue(1)
@maxValue(999)
param maxSessionLimit int = 2

@description('Personal pools only -- how a desktop becomes bound to a user.')
@allowed([
  'Automatic'
  'Direct'
])
param personalDesktopAssignmentType string = 'Automatic'

@description('''
Registration token lifetime. Azure permits 1 hour to 30 days.
This token is the JOIN SECRET for the pool: anything holding it can register as
a session host, so keep it short. Default is 24h from deployment time.
utcNow() is only legal in a parameter default, which is why it lives here.
''')
param registrationTokenExpiration string = dateTimeAdd(utcNow('u'), 'PT24H')

@description('''
Entra object IDs (users or groups) to grant "Desktop Virtualization User" on the
desktop application group. Without this the desktop never appears in a user feed.
NOTE: this is only half of access -- users ALSO need "Virtual Machine User Login"
on the session hosts, which session-hosts.bicep grants.
''')
param desktopUserPrincipalIds array = []

@description('Set false when granting to groups rather than users -- skips Entra principal-type lookup.')
param principalsAreUsers bool = true

@description('Friendly name shown to users in their client feed.')
param workspaceFriendlyName string = 'Desktops'

@description('Tags applied to every resource.')
param tags object = {}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

var hostPoolName = '${namePrefix}-hp'
var appGroupName = '${namePrefix}-dag'
var workspaceName = '${namePrefix}-ws'

var isPersonal = hostPoolType == 'Personal'

// Personal pools are 1:1 by definition and Azure rejects Persistent on Pooled,
// so derive both rather than trusting the caller to keep them consistent.
var effectiveLoadBalancerType = isPersonal ? 'Persistent' : loadBalancerType
var effectiveMaxSessionLimit = isPersonal ? 1 : maxSessionLimit

// Built-in role: Desktop Virtualization User
var desktopVirtualizationUserRoleId = '1d18fff3-a72a-46b5-b4a9-0b38a3cd7e63'

// ---------------------------------------------------------------------------
// Host pool
// ---------------------------------------------------------------------------

resource hostPool 'Microsoft.DesktopVirtualization/hostPools@2024-04-03' = {
  name: hostPoolName
  location: location
  tags: tags
  properties: {
    hostPoolType: hostPoolType
    loadBalancerType: effectiveLoadBalancerType
    maxSessionLimit: effectiveMaxSessionLimit
    // Required for Personal pools; Azure rejects the create without it.
    personalDesktopAssignmentType: isPersonal ? personalDesktopAssignmentType : null
    preferredAppGroupType: 'Desktop'
    startVMOnConnect: true
    validationEnvironment: false
    // Without registrationInfo no session host can ever join this pool.
    registrationInfo: {
      expirationTime: registrationTokenExpiration
      registrationTokenOperation: 'Update'
    }
    customRdpProperty: 'targetisaadjoined:i:1;enablerdsaadauth:i:1;'
  }
}

// ---------------------------------------------------------------------------
// Desktop application group
//
// A host pool alone publishes nothing. The app group is what turns "some VMs"
// into "a desktop a user can be granted".
// ---------------------------------------------------------------------------

resource appGroup 'Microsoft.DesktopVirtualization/applicationGroups@2024-04-03' = {
  name: appGroupName
  location: location
  tags: tags
  properties: {
    hostPoolArmPath: hostPool.id
    applicationGroupType: 'Desktop'
    friendlyName: workspaceFriendlyName
  }
}

// ---------------------------------------------------------------------------
// Workspace
//
// The workspace is what the client actually subscribes to. An app group not
// referenced by a workspace is invisible no matter how the RBAC is set.
// ---------------------------------------------------------------------------

resource workspace 'Microsoft.DesktopVirtualization/workspaces@2024-04-03' = {
  name: workspaceName
  location: location
  tags: tags
  properties: {
    friendlyName: workspaceFriendlyName
    applicationGroupReferences: [
      appGroup.id
    ]
  }
}

// ---------------------------------------------------------------------------
// RBAC -- Desktop Virtualization User on the app group
//
// Deterministic GUID names so re-running converges instead of erroring on a
// duplicate assignment.
// ---------------------------------------------------------------------------

resource desktopUserAssignments 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for principalId in desktopUserPrincipalIds: {
    name: guid(appGroup.id, principalId, desktopVirtualizationUserRoleId)
    scope: appGroup
    properties: {
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        desktopVirtualizationUserRoleId
      )
      principalId: principalId
      principalType: principalsAreUsers ? 'User' : 'Group'
    }
  }
]

// ---------------------------------------------------------------------------
// Outputs
//
// The registration token is deliberately NOT an output. Deployment outputs are
// readable by anyone with reader access to the deployment history, and this
// token lets a machine join the pool. Mint it on demand instead:
//   az rest --method POST --uri "<hostPoolResourceId>/retrieveRegistrationToken?api-version=2024-04-03"
// ---------------------------------------------------------------------------

output hostPoolName string = hostPool.name
output hostPoolResourceId string = hostPool.id
output appGroupName string = appGroup.name
output appGroupResourceId string = appGroup.id
output workspaceName string = workspace.name
output workspaceResourceId string = workspace.id
output location string = location
