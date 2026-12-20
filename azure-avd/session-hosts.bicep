// ============================================================================
// AVD session hosts -- VMs + Entra ID join + AVD agent registration
//
// This is the DAY-2 artifact. In production our control plane invokes it per
// batch (mint a registration token via the API, then submit this deployment)
// rather than a human running it -- session hosts churn far too often to be
// managed by hand. It is a template rather than a chain of imperative calls so
// that a partial failure is a failed deployment, not a half-built VM that has
// joined Entra but never registered with the pool.
//
// The registration token is NOT generated here. Mint it against an existing
// host pool immediately before deploying:
//
//   az rest --method POST \
//     --uri "<hostPoolResourceId>/retrieveRegistrationToken?api-version=2024-04-03"
//
// SCOPE: resource group -- the same one as landing-zone.bicep.
// ============================================================================

targetScope = 'resourceGroup'

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

@description('Short prefix for VM names. Keep it SHORT -- Windows computer names cap at 15 chars and we append "-0", "-1", ...')
@minLength(2)
@maxLength(11)
param namePrefix string

@description('Name of the existing host pool these hosts will register with.')
param hostPoolName string

@description('Registration token for the host pool. Mint it immediately before deploying -- it is the join secret for the pool.')
@secure()
param hostPoolRegistrationToken string

@description('Region for the VMs. May differ from the AVD metadata region.')
param location string = resourceGroup().location

@description('How many session hosts to create.')
@minValue(1)
@maxValue(50)
param vmCount int = 2

@description('Index to start numbering at, so later batches do not collide with existing hosts.')
@minValue(0)
param vmIndexStart int = 0

@description('VM size. D4as_v5 = 4 vCPU / 16 GB, a reasonable multi-session starting point.')
param vmSize string = 'Standard_D4as_v5'

@description('''
OS disk type. Standard SSD is the deliberate default: OS disks bill 24/7 even
while the VM is deallocated, and Premium roughly doubles that standing cost for
a lab. Move to Premium_LRS for latency-sensitive production pools.
''')
@allowed([
  'Standard_LRS'
  'StandardSSD_LRS'
  'Premium_LRS'
])
param osDiskType string = 'StandardSSD_LRS'

@description('Local administrator username for the session hosts.')
param adminUsername string

@description('Local administrator password. Never commit this -- pass it at deploy time.')
@secure()
param adminPassword string

@description('Existing subnet resource ID. Leave empty to create a lab VNet.')
param existingSubnetResourceId string = ''

@description('Address space used only when creating a lab VNet.')
param vnetAddressPrefix string = '10.42.0.0/16'

@description('Subnet prefix used only when creating a lab VNet.')
param subnetAddressPrefix string = '10.42.1.0/24'

@description('Marketplace image for the session hosts. Default is Windows 11 Enterprise multi-session 24H2.')
param imageReference object = {
  publisher: 'MicrosoftWindowsDesktop'
  offer: 'windows-11'
  sku: 'win11-24h2-avd'
  version: 'latest'
}

@description('''
AVD agent DSC configuration package.

WARNING: VERSION-SENSITIVE: Microsoft revises this URL as the agent ships. If a
deployment fails inside the DSC extension, check this first -- a stale package is
the usual cause. Confirm the current URL against Microsoft's published AVD ARM
template before a production rollout.
''')
param avdAgentPackageUrl string = 'https://wvdportalstorageblob.blob.core.windows.net/galleryartifacts/Configuration_1.0.02790.438.zip'

@description('''
Entra object IDs granted "Virtual Machine User Login" on this resource group.

This is the OTHER half of desktop access. landing-zone.bicep grants
"Desktop Virtualization User" so the desktop appears in the feed; this grants the
OS the right to accept the sign-in. Grant only one and users get a visible
desktop that refuses their login -- the single most common Entra-join AVD failure.
''')
param desktopUserPrincipalIds array = []

@description('Set false when granting to groups rather than users.')
param principalsAreUsers bool = true

@description('Tags applied to every resource.')
param tags object = {}

// ---------------------------------------------------------------------------
// Variables
// ---------------------------------------------------------------------------

var createVnet = empty(existingSubnetResourceId)
var vnetName = '${namePrefix}-vnet'
var subnetName = 'session-hosts'

// Built-in role: Virtual Machine User Login
var vmUserLoginRoleId = 'fb879df8-f326-4884-b1cf-06f3ad86be52'

// ---------------------------------------------------------------------------
// Network (lab convenience only -- production passes an existing subnet)
// ---------------------------------------------------------------------------

resource vnet 'Microsoft.Network/virtualNetworks@2023-11-01' = if (createVnet) {
  name: vnetName
  location: location
  tags: tags
  properties: {
    addressSpace: {
      addressPrefixes: [
        vnetAddressPrefix
      ]
    }
    subnets: [
      {
        name: subnetName
        properties: {
          addressPrefix: subnetAddressPrefix
        }
      }
    ]
  }
}

var subnetId = createVnet ? '${vnet.id}/subnets/${subnetName}' : existingSubnetResourceId

// ---------------------------------------------------------------------------
// NICs
//
// No public IPs by design: session hosts are reached through the AVD gateway (or
// our own relay), never directly from the internet.
// ---------------------------------------------------------------------------

resource nics 'Microsoft.Network/networkInterfaces@2023-11-01' = [
  for i in range(0, vmCount): {
    name: '${namePrefix}-${vmIndexStart + i}-nic'
    location: location
    tags: tags
    properties: {
      ipConfigurations: [
        {
          name: 'ipconfig1'
          properties: {
            privateIPAllocationMethod: 'Dynamic'
            subnet: {
              id: subnetId
            }
          }
        }
      ]
    }
  }
]

// ---------------------------------------------------------------------------
// Session host VMs
//
// Trusted Launch with vTPM is not optional -- Windows 11 requires a TPM.
// ---------------------------------------------------------------------------

resource vms 'Microsoft.Compute/virtualMachines@2024-07-01' = [
  for i in range(0, vmCount): {
    name: '${namePrefix}-${vmIndexStart + i}'
    location: location
    tags: tags
    properties: {
      hardwareProfile: {
        vmSize: vmSize
      }
      storageProfile: {
        imageReference: imageReference
        osDisk: {
          createOption: 'FromImage'
          managedDisk: {
            storageAccountType: osDiskType
          }
          deleteOption: 'Delete'
        }
      }
      osProfile: {
        // Name is set at CREATE time -- no rename-then-reboot dance, and therefore
        // none of the parallel-provisioning races that plagues clone-and-rename.
        computerName: '${namePrefix}-${vmIndexStart + i}'
        adminUsername: adminUsername
        adminPassword: adminPassword
        windowsConfiguration: {
          enableAutomaticUpdates: false
          provisionVMAgent: true
        }
      }
      networkProfile: {
        networkInterfaces: [
          {
            id: nics[i].id
            properties: {
              deleteOption: 'Delete'
            }
          }
        ]
      }
      securityProfile: {
        securityType: 'TrustedLaunch'
        uefiSettings: {
          secureBootEnabled: true
          vTpmEnabled: true
        }
      }
      diagnosticsProfile: {
        bootDiagnostics: {
          // Managed boot diagnostics: free, and the only console-ish access you
          // get on Azure when RDP itself is what's broken.
          enabled: true
        }
      }
    }
  }
]

// ---------------------------------------------------------------------------
// Entra ID join
//
// Must complete before the AVD agent registers, otherwise the host registers
// against an identity it does not yet have.
// ---------------------------------------------------------------------------

resource aadJoin 'Microsoft.Compute/virtualMachines/extensions@2024-07-01' = [
  for i in range(0, vmCount): {
    parent: vms[i]
    name: 'AADLoginForWindows'
    location: location
    properties: {
      publisher: 'Microsoft.Azure.ActiveDirectory'
      type: 'AADLoginForWindows'
      typeHandlerVersion: '2.0'
      autoUpgradeMinorVersion: true
    }
  }
]

// ---------------------------------------------------------------------------
// AVD agent -- registers the VM as a session host in the pool
// ---------------------------------------------------------------------------

resource avdAgent 'Microsoft.Compute/virtualMachines/extensions@2024-07-01' = [
  for i in range(0, vmCount): {
    parent: vms[i]
    name: 'AvdAgentDsc'
    location: location
    properties: {
      publisher: 'Microsoft.Powershell'
      type: 'DSC'
      typeHandlerVersion: '2.73'
      autoUpgradeMinorVersion: true
      settings: {
        modulesUrl: avdAgentPackageUrl
        configurationFunction: 'Configuration.ps1\\AddSessionHost'
        properties: {
          hostPoolName: hostPoolName
          aadJoin: true
        }
      }
      protectedSettings: {
        // Kept out of `settings` so the join secret is not readable from the
        // VM's extension state.
        properties: {
          registrationInfoToken: hostPoolRegistrationToken
        }
      }
    }
    dependsOn: [
      aadJoin[i]
    ]
  }
]

// ---------------------------------------------------------------------------
// RBAC -- Virtual Machine User Login at resource group scope
// ---------------------------------------------------------------------------

resource vmUserAssignments 'Microsoft.Authorization/roleAssignments@2022-04-01' = [
  for principalId in desktopUserPrincipalIds: {
    name: guid(resourceGroup().id, principalId, vmUserLoginRoleId)
    properties: {
      roleDefinitionId: subscriptionResourceId(
        'Microsoft.Authorization/roleDefinitions',
        vmUserLoginRoleId
      )
      principalId: principalId
      principalType: principalsAreUsers ? 'User' : 'Group'
    }
  }
]

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

output sessionHostNames array = [for i in range(0, vmCount): '${namePrefix}-${vmIndexStart + i}']
output subnetResourceId string = subnetId
