@description('Key Vault that holds the Studio H2 encryption key.')
param keyVaultName string

@description('Recovery snapshot created before the first encrypted-storage startup.')
param snapshotName string

@description('Name of the existing VM OS disk that backs the Studio state volume.')
param osDiskName string

@description('System-assigned managed identity principal ID of the Studio VM.')
param vmPrincipalId string

@description('Static public egress IP of the Studio VM, used to restrict Key Vault networking.')
param vmPublicIp string

param location string = resourceGroup().location

var secretsUserRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b69e6')

// Keep the vault reachable only from the VM's verified static egress IP.
resource keyVault 'Microsoft.KeyVault/vaults@2025-05-01' = {
  name: keyVaultName
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: {
      family: 'A'
      name: 'standard'
    }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      bypass: 'AzureServices'
      defaultAction: 'Deny'
      ipRules: [
        {
          value: '${vmPublicIp}/32'
        }
      ]
      virtualNetworkRules: []
    }
  }
}

resource vmSecretsAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, vmPrincipalId, secretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: secretsUserRoleId
    principalId: vmPrincipalId
    principalType: 'ServicePrincipal'
  }
}

// Restrict snapshot export; it remains usable as a managed-disk restore source.
resource stateRecoverySnapshot 'Microsoft.Compute/snapshots@2025-01-02' = {
  name: snapshotName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  properties: {
    creationData: {
      createOption: 'Copy'
      sourceResourceId: resourceId('Microsoft.Compute/disks', osDiskName)
    }
    incremental: true
    networkAccessPolicy: 'DenyAll'
    publicNetworkAccess: 'Disabled'
  }
}

output keyVaultUri string = keyVault.properties.vaultUri
output snapshotId string = stateRecoverySnapshot.id
