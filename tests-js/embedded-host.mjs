import { createOpenPanelModule } from '../dist-module/package/openpanel.js'
import { createDefaultOpenPanelHostServices } from '../src/standalone/standaloneHost.ts'

const services = createDefaultOpenPanelHostServices()
const root = document.getElementById('root')
const app = createOpenPanelModule(services)
services.navigation = {
  requestExit() {
    app.unmount()
    root.textContent = 'Host received exit'
  },
}
app.mount(root, {
  mode: 'embedded', ownership: { windowClose: false },
  projectId: 'disposable',
  initialProject: {
    cytometer: 'aurora', configuration: '5l_uv_v_b_yg_r', slots: [''], markers: {},
    tab: 'panel', theme: 'light', sidebarWidth: 214, sidebarCollapsed: false,
    plotScale: 80, plotScaleMode: 'fit-width', wizard: null, cytometerPanels: {},
  },
})
