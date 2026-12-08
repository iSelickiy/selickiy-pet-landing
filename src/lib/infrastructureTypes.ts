export interface ServiceSummary {
  name: string
  image: string
  state: string
  status: string
}

export interface ServerOverview {
  resources: {
    memory: { total: number; used: number }
    disk: { total: number; used: number }
  }
  services: ServiceSummary[]
}

export type ContainerAction = 'start' | 'stop' | 'restart'
