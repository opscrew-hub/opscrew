# What the smoke tests read: the scheme the app sees, and a request that takes a while.
class ProbeController < ApplicationController
  def whoami
    render json: { scheme: request.scheme, pid: Process.pid }
  end

  def slow
    sleep Float(params.fetch(:s, "1"))
    render plain: "done"
  end
end
