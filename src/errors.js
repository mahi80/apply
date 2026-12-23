export class ManualActionError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ManualActionError'
  }
}

export class UserSkippedJob extends Error {
  constructor(message = 'Skipped') {
    super(message)
    this.name = 'UserSkippedJob'
  }
}

export class RunStoppedError extends Error {
  constructor(message = 'Run stopped') {
    super(message)
    this.name = 'RunStoppedError'
  }
}
